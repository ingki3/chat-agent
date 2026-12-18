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
} from "../src/api.js";
import { AttachmentChips, chipName, useAttachments, type Attachment } from "../src/chat/Attachments.js";
import {
  BIG_TIMING,
  BigUploads,
  BigUploadsContext,
  goesOn,
  isBreak,
  progressOf,
  type BigDeps,
  type BigEntry,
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

/** A scripted server: `fail` says what the next calls of a kind do instead; `hold` keeps a piece until opened. */
function fakeServer(o: { boot?: string; piece?: number } = {}) {
  const piece = o.piece ?? 10;
  const calls: Call[] = [];
  const held = new Map<string, number>();
  const totals = new Map<string, number>();
  const fail: Partial<Record<Call["what"], (() => unknown)[]>> = {};
  const gates: Record<string, Promise<void>> = {};
  const failing = (what: Call["what"]) => fail[what]?.shift();
  const aborted = (signal: AbortSignal | undefined) =>
    new Promise<never>((_, reject) =>
      signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), {
        once: true,
      }),
    );
  const api: BigDeps["api"] = {
    startBig: async (_c, body, account) => {
      calls.push({ what: "start", uploadId: body.uploadId, account });
      const f = failing("start");
      if (f) throw f();
      totals.set(body.uploadId, body.bytes);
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
  return { api, calls, fail, hold };
}

const audio = (bytes: number, name = "녹음.m4a") =>
  new File([new Uint8Array(bytes)], name, { type: "audio/mp4" });
const clock = { t: 1_000_000 };
const QUICK = { ...BIG_TIMING, retryMs: 20 };
function uploads(
  server: ReturnType<typeof fakeServer>,
  o: { win?: FakeWindow; timing?: typeof BIG_TIMING } = {},
) {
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

  it("breaks for longer than the server keeps an upload (an hour): failed, with the time's words", async () => {
    const server = fakeServer();
    server.fail.piece = Array.from({ length: 10_000 }, () => () => new TypeError("Failed to fetch"));
    const { b } = uploads(server);
    b.add({ uploadId: "u1", file: audio(25), conversation: B, fromNewChat: false });
    await until(() => entry(b, "u1")?.waiting === true);
    clock.t += BIG_TIMING.keepMs + 1;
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
const now: { items: Attachment[]; add: (p: Iterable<File>) => void; remove: (k: string) => void } = {
  items: [],
  add: () => {},
  remove: () => {},
};
let listed: UploadedFile[] = [];
/** The conversation the composer shows (a new chat that stops going on with it: undefined). */
let shown: string | undefined = "B";
function Composer() {
  const a = useAttachments(B, listed, undefined, undefined, { conversationId: shown });
  useLayoutEffect(() => {
    now.items = a.items;
    now.add = a.add;
    now.remove = a.remove;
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
    Object.assign(now, { items: [], add: () => {}, remove: () => {} });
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
    now.add([audio(BIG, `회의-${secret}.m4a`)]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    const go = server.hold(uploadId, 2);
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
    now.add([audio(BIG)]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    const go = server.hold(uploadId, 2);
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
      listed = when === "now" ? [sentThere] : [];
      await open(b);
      if (when === "read again") {
        listed = [sentThere];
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
    now.add([audio(BIG)]);
    await settle();
    const uploadId = now.items[0]!.uploadId!;
    const go = server.hold(uploadId, 2);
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

describe("a new chat goes on with its conversation (#376 review 2 — `goesOn`)", () => {
  /** That new chat's uploads (`ids`) and the account's uploads under way (`underWay`, as each call finds them). */
  const tracking = (ids: () => string[], underWay: () => string[] = () => []) => ({
    newChatUploads: () => new Set(ids()),
    list: () => underWay().map((uploadId) => ({ uploadId, state: "sending" }) as BigEntry),
  });

  it("a read that fails for a break is read again — never taken for 'no' (it gave the conversation up); then its unsent file: yes", async () => {
    let reads = 0;
    const r = await goesOn({
      conversationId: "NEW",
      uploads: tracking(() => ["u1"]),
      read: async () => {
        reads++;
        if (reads === 1) throw new TypeError("Failed to fetch");
        if (reads === 2) throw new ApiError(503, "unknown");
        if (reads === 3) throw new ApiError(429, "rate_limited");
        return [row({ uploadId: "u1" })];
      },
      retryMs: 5,
    });
    expect(r.goesOn).toBe(true);
    expect(reads).toBe(4);
  });

  it("no when it is gone (404) or refused (400), when anything was sent to it, when none of its files is left (another tab removed it)", async () => {
    for (const [status, code] of [
      [404, "not_found"],
      [400, "invalid_request"],
    ] as const) {
      let reads = 0;
      const r = await goesOn({
        conversationId: "NEW",
        uploads: tracking(() => ["u1"]),
        read: async () => {
          reads++;
          throw new ApiError(status, code);
        },
        retryMs: 5,
      });
      expect([status, r.goesOn, r.stopped, reads]).toEqual([status, false, undefined, 1]);
    }
    const sent = await goesOn({
      conversationId: "NEW",
      uploads: tracking(() => ["u1"]),
      read: async () => [row({ uploadId: "u1", messageId: "m1" })],
    });
    expect(sent.goesOn).toBe(false);
    const removed = await goesOn({
      conversationId: "NEW",
      uploads: tracking(() => ["u1"]),
      read: async () => [],
    });
    expect(removed.goesOn).toBe(false);
    // A file of another upload there is not this new chat's.
    const other = await goesOn({
      conversationId: "NEW",
      uploads: tracking(() => ["u1"]),
      read: async () => [row({ uploadId: "u9" })],
    });
    expect(other.goesOn).toBe(false);
  });

  it("yes while one of its uploads is under way (its file not listed yet), or was when the list was asked for and finished meanwhile; no when it failed meanwhile", async () => {
    const going = await goesOn({
      conversationId: "NEW",
      uploads: tracking(
        () => ["u1"],
        () => ["u1"],
      ),
      read: async () => [],
    });
    expect(going.goesOn).toBe(true);
    // Under way when asked; done (and taken by the composer) before the answer came: its file may be newer than it.
    let phase = "before";
    const finished = await goesOn({
      conversationId: "NEW",
      uploads: tracking(
        () => ["u1"],
        () => (phase === "before" ? ["u1"] : []),
      ),
      read: async () => {
        phase = "after";
        return [];
      },
    });
    expect(finished.goesOn).toBe(true);
    // Failed meanwhile: no longer that new chat's.
    phase = "before";
    const failed = await goesOn({
      conversationId: "NEW",
      uploads: tracking(
        () => (phase === "before" ? ["u1"] : []),
        () => (phase === "before" ? ["u1"] : []),
      ),
      read: async () => {
        phase = "after";
        return [];
      },
    });
    expect(failed.goesOn).toBe(false);
    // Another upload under way (not that new chat's) does not count.
    const others = await goesOn({
      conversationId: "NEW",
      uploads: tracking(
        () => ["u1"],
        () => ["u9"],
      ),
      read: async () => [],
    });
    expect(others.goesOn).toBe(false);
  });

  it("a screen gone while its read fails: stopped — nothing decided (the new chat's conversation is not given up)", async () => {
    let stop = false;
    const r = await goesOn({
      conversationId: "NEW",
      uploads: tracking(() => ["u1"]),
      read: async () => {
        stop = true;
        throw new TypeError("Failed to fetch");
      },
      retryMs: 5,
      stopped: () => stop,
    });
    expect(r).toEqual({ goesOn: false, stopped: true });
  });

  it("with the account's uploads: one under way from a new chat — yes in its conversation, and only there", async () => {
    const server = fakeServer({ piece: 10 });
    const hold = server.hold("n1", 1);
    const { b } = uploads(server);
    b.add({ uploadId: "n1", file: audio(25), conversation: async () => "NEW", fromNewChat: true });
    await until(() => entry(b, "n1")?.state === "sending");
    expect((await goesOn({ conversationId: "NEW", uploads: b, read: async () => [] })).goesOn).toBe(true);
    expect([...b.newChatUploads("ELSE")]).toEqual([]);
    expect((await goesOn({ conversationId: "ELSE", uploads: b, read: async () => [] })).goesOn).toBe(false);
    hold();
    b.close();
  });
});

describe("restored chips are matched by their upload (#376 review 2)", () => {
  beforeEach(() => {
    listed = [];
    shown = "B";
    Object.assign(now, { items: [], add: () => {}, remove: () => {} });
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
    listed = [{ ...stored, messageId: "m-other-tab" }];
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
