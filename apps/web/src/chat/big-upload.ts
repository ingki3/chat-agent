import { createContext, useContext } from "react";
import type { UploadedFile } from "@agentlee/shared";
import {
  ApiError,
  BIG_EXPIRED_TEXT,
  BIG_RESTARTED_TEXT,
  errorText,
  files as filesApi,
  ResponseReadError,
} from "../api.js";

/**
 * Big audio and video uploads of one account (#376, spec v2): files over 50 MB go in pieces — a start, the pieces one
 * after the other, a finish — from this page, one file at a time (the others wait their turn). It belongs to the
 * account (`AccountData`, like the `Outbox`): every request says which (`ACCOUNT_HEADER`), and a sign-out or another
 * account closes it — what is under way stops. A composer shows its uploads as chips (`useAttachments`), and one that
 * mounts again later (another screen and back) finds them here (Q5 A).
 *
 * The same page carries on after a break (Q2 A): a request the network lost (or that took past its deadline, or
 * answered by something in front of the server) is sent again — at once when the browser says it is online again,
 * else every 5 s — from where the server is (a piece it already has is taken again by its bytes, a finish asked again
 * answers with the file). A refusal of the server is not sent again. An hour without any piece taken, and the server
 * dropped it too (Q3 A).
 */
export type BigEntry = {
  uploadId: string;
  /** Known once the upload started (the new chat makes its conversation on the first file). */
  conversationId: string | undefined;
  /** The name as picked: never shown (the chip shows the kind until the server's name is known, #308). */
  name: string;
  bytes: number;
  /** Bytes the server said it holds. */
  received: number;
  state: "queued" | "sending" | "finishing" | "done" | "failed";
  /** A break: waiting for the connection to send again. */
  waiting: boolean;
  error?: string | undefined;
  file?: UploadedFile | undefined;
  /** Started on a new-chat screen: the next new-chat screen picks its conversation up again (#376 plan v2). */
  fromNewChat: boolean;
};

/** The waits (#376): a piece's request, a start's or finish's, between tries, and the server's keep time. */
export const BIG_TIMING = { pieceMs: 120_000, callMs: 60_000, retryMs: 5000, keepMs: 60 * 60_000 };

/** What the uploads use of the page (tests give their own). */
export type BigDeps = {
  api: Pick<typeof filesApi, "startBig" | "putPiece" | "finishBig">;
  digest: (data: ArrayBuffer) => Promise<ArrayBuffer>;
  now: () => number;
  /** The page's window: `online`/`offline`/`beforeunload` (none outside a browser). */
  window: Pick<Window, "addEventListener" | "removeEventListener"> | undefined;
  timing: typeof BIG_TIMING;
};

const pageDeps = (): BigDeps => ({
  api: filesApi,
  digest: (d) => crypto.subtle.digest("SHA-256", d),
  now: Date.now,
  window: typeof window === "undefined" ? undefined : window,
  timing: BIG_TIMING,
});

/**
 * Whether a failure is the way, not the server's answer — sent again: no answer at all (the network, our deadline,
 * offline), an answer that could not be read, a page of something in front of the server (502·503·504, Cloudflare's
 * 52x), the server stopping (`shutting_down`). Every refusal of the server (4xx, 507, its own 500) is final.
 */
export function isBreak(e: unknown): boolean {
  if (e instanceof ApiError) {
    if (e.code === "shutting_down") return true;
    if (e.code === "unknown") return e.status === 0 || e.status >= 500;
    return e.status === 502 || e.status === 503 || e.status === 504;
  }
  if (e instanceof ResponseReadError) return e.build !== "mismatch";
  return true;
}

class Stopped extends Error {}

type Job = BigEntry & {
  blob: File;
  /** Its conversation, asked for as it is added (the new chat makes it on the first file, as for every upload). */
  where: Promise<string>;
  abort?: AbortController | undefined;
  boot?: string | undefined;
  lastTaken: number;
  stopped: boolean;
};

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/**
 * A big upload's progress on its chip (#376 C7(a)): the share of the file the server holds, in whole percent, rounded
 * down — multiplied before it is divided, so a share that is a whole percent is that percent (232 MB of 400 MB is 58,
 * where 232 / 400 × 100 is 57.99… in floating point).
 */
export const progressOf = (received: number, bytes: number): number =>
  bytes > 0 ? Math.floor((received * 100) / bytes) : 0;

export class BigUploads {
  private readonly jobs = new Map<string, Job>();
  private readonly listeners = new Set<() => void>();
  private view: readonly BigEntry[] = [];
  private running = false;
  private closed = false;
  /**
   * The new-chat screen's conversation and its big uploads that are under way or whose file is still unsent there
   * (plan v2 P8): the next new-chat screen goes on with that conversation only while one of them is left.
   */
  private newChat: { conversationId: string; uploads: Set<string> } | undefined;
  private wake: (() => void) | undefined;
  private leaving = false;
  private readonly deps: BigDeps;

  constructor(
    /** The signed-in account (#308): its requests say so. */
    readonly account: string | undefined,
    deps: Partial<BigDeps> = {},
  ) {
    this.deps = { ...pageDeps(), ...deps };
    this.deps.window?.addEventListener("online", this.onOnline);
    this.deps.window?.addEventListener("offline", this.onOffline);
  }

  /** A file over 50 MB picked, dropped or pasted: it goes when its turn comes. */
  add(o: { uploadId: string; file: File; conversation: () => Promise<string>; fromNewChat: boolean }): void {
    if (this.closed) return;
    const job: Job = {
      uploadId: o.uploadId,
      conversationId: undefined,
      name: o.file.name,
      bytes: o.file.size,
      received: 0,
      state: "queued",
      waiting: false,
      fromNewChat: o.fromNewChat,
      blob: o.file,
      where: o.conversation(),
      lastTaken: this.deps.now(),
      stopped: false,
    };
    // Known at once, also while it waits its turn: a new-chat screen opened meanwhile goes on with it (plan v2).
    job.where.then(
      (id) => {
        if (job.stopped || this.closed) return;
        job.conversationId = id;
        if (job.fromNewChat) this.track(id, job.uploadId);
        this.changed();
      },
      // Its failure is the run's: said on its chip when its turn comes.
      () => {},
    );
    this.jobs.set(o.uploadId, job);
    this.changed();
    void this.pump();
  }

  /** ✕ on its chip: nothing more of it is sent (the request under way is cut); the composer cancels it on the server. */
  cancel(uploadId: string): void {
    this.untrack(uploadId);
    const job = this.jobs.get(uploadId);
    if (!job) return;
    job.stopped = true;
    job.abort?.abort();
    this.jobs.delete(uploadId);
    this.changed();
  }

  /**
   * A finished big upload's file is no longer an unsent attachment of the new chat (its chip's ✕, or the latest list
   * shows it sent — from another tab, say): no longer a reason for a new chat to go on with that conversation.
   */
  discard(uploadId: string): void {
    this.untrack(uploadId);
  }

  /** A composer takes a finished (or failed) upload into its chips: it is no longer here. */
  take(uploadId: string): BigEntry | undefined {
    const job = this.jobs.get(uploadId);
    if (!job || (job.state !== "done" && job.state !== "failed")) return undefined;
    this.jobs.delete(uploadId);
    this.changed();
    return this.entryOf(job);
  }

  /** Every upload here, in the order they were added (a stable array until one changes — `useSyncExternalStore`). */
  list = (): readonly BigEntry[] => this.view;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /**
   * The conversation a new-chat screen made for a big upload, while one of its big uploads there is under way or its
   * file is still unsent (not removed, not failed, nothing sent to it): the next new-chat screen picks it up — its
   * upload's chip, then its send (plan v2 P8). That screen still checks the conversation's list first (ChatPage).
   */
  newChatConversation(): string | undefined {
    return this.newChat && this.newChat.uploads.size > 0 ? this.newChat.conversationId : undefined;
  }

  /** The new chat's big uploads in this conversation that are under way or whose file is still unsent there. */
  newChatUploads(conversationId: string): ReadonlySet<string> {
    return this.newChat?.conversationId === conversationId ? new Set(this.newChat.uploads) : new Set();
  }

  /** Something was sent to it (or it went): a new chat starts a conversation of its own again. */
  forgetNewChat(conversationId?: string): void {
    if (!this.newChat || (conversationId !== undefined && this.newChat.conversationId !== conversationId))
      return;
    this.newChat = undefined;
    this.changed();
  }

  /** Open again after a `close` (React's StrictMode runs an effect's cleanup once before running it again). */
  open(): void {
    if (!this.closed) return;
    this.closed = false;
    this.deps.window?.addEventListener("online", this.onOnline);
    this.deps.window?.addEventListener("offline", this.onOffline);
  }

  /** Signed out or another account: everything stops (their pieces go on the server after their time). */
  close(): void {
    this.closed = true;
    this.newChat = undefined;
    for (const job of this.jobs.values()) {
      job.stopped = true;
      job.abort?.abort();
    }
    this.jobs.clear();
    this.wake?.();
    this.deps.window?.removeEventListener("online", this.onOnline);
    this.deps.window?.removeEventListener("offline", this.onOffline);
    this.changed();
  }

  // ---- inside ----

  private track(conversationId: string, uploadId: string): void {
    if (!this.newChat || this.newChat.conversationId !== conversationId)
      this.newChat = { conversationId, uploads: new Set() };
    this.newChat.uploads.add(uploadId);
  }

  private untrack(uploadId: string): void {
    if (this.newChat?.uploads.delete(uploadId)) this.changed();
  }

  private readonly onOnline = () => this.wake?.();
  /** Offline: the request under way is cut at once — a break, sent again once online. */
  private readonly onOffline = () => {
    for (const job of this.jobs.values()) job.abort?.abort();
  };
  /** Leaving the page while a big upload is under way: the browser asks first. */
  private readonly onLeave = (e: Event) => {
    e.preventDefault();
    (e as BeforeUnloadEvent).returnValue = "";
  };

  private entryOf(job: Job): BigEntry {
    return {
      uploadId: job.uploadId,
      conversationId: job.conversationId,
      name: job.name,
      bytes: job.bytes,
      received: job.received,
      state: job.state,
      waiting: job.waiting,
      error: job.error,
      file: job.file,
      fromNewChat: job.fromNewChat,
    };
  }

  private changed(): void {
    this.view = [...this.jobs.values()].map((j) => this.entryOf(j));
    const busy = this.view.some((e) => e.state !== "done" && e.state !== "failed");
    if (busy !== this.leaving) {
      this.leaving = busy;
      if (busy) this.deps.window?.addEventListener("beforeunload", this.onLeave);
      else this.deps.window?.removeEventListener("beforeunload", this.onLeave);
    }
    for (const fn of [...this.listeners]) fn();
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (;;) {
        if (this.closed) return;
        const job = [...this.jobs.values()].find((j) => j.state === "queued");
        if (!job) return;
        await this.run(job);
      }
    } finally {
      this.running = false;
    }
  }

  private async run(job: Job): Promise<void> {
    const { api, digest, timing } = this.deps;
    job.state = "sending";
    this.changed();
    try {
      const id = await job.where;
      if (job.stopped) return;
      const st = await this.again(
        job,
        (signal) =>
          api.startBig(
            id,
            { uploadId: job.uploadId, name: job.name, bytes: job.bytes },
            this.account,
            signal,
          ),
        timing.callMs,
      );
      job.boot = st.boot;
      this.took(job, st.received);
      for (let seq = Math.floor(st.received / st.pieceBytes) + 1; seq <= st.pieces; seq++) {
        const piece = job.blob.slice((seq - 1) * st.pieceBytes, Math.min(seq * st.pieceBytes, job.bytes));
        const sha = hex(await digest(await piece.arrayBuffer()));
        const ack = await this.again(
          job,
          (signal) => api.putPiece(id, job.uploadId, seq, piece, sha, this.account, signal),
          timing.pieceMs,
        );
        this.took(job, ack.received);
      }
      job.state = "finishing";
      this.changed();
      // After the last piece a break sends the finish again (spec v2 보충 ⑤): it answers with the file either way.
      const file = await this.again(
        job,
        (signal) => api.finishBig(id, job.uploadId, this.account, signal),
        timing.callMs,
      );
      job.state = "done";
      job.file = file;
      job.received = job.bytes;
      this.changed();
    } catch (e) {
      if (job.stopped || this.closed || e instanceof Stopped) return;
      job.state = "failed";
      job.waiting = false;
      job.error = this.failure(job, e);
      // Nothing of it was stored: no reason for a new chat to go on with its conversation.
      this.newChat?.uploads.delete(job.uploadId);
      this.changed();
    } finally {
      job.abort = undefined;
    }
  }

  private took(job: Job, received: number): void {
    job.received = received;
    job.lastTaken = this.deps.now();
    if (job.waiting) job.waiting = false;
    this.changed();
  }

  /** One request, sent again after every break until it is answered (or the upload stops, or its keep time is over). */
  private async again<T>(job: Job, call: (signal: AbortSignal) => Promise<T>, deadline: number): Promise<T> {
    const { now, timing } = this.deps;
    for (;;) {
      if (job.stopped || this.closed) throw new Stopped();
      const ctl = new AbortController();
      job.abort = ctl;
      const timer = setTimeout(() => ctl.abort(), deadline);
      try {
        const r = await call(ctl.signal);
        if (job.waiting) {
          job.waiting = false;
          this.changed();
        }
        return r;
      } catch (e) {
        if (job.stopped || this.closed) throw new Stopped();
        if (!isBreak(e)) throw e;
        // Nothing taken for the server's keep time: it dropped the upload too (Q3 A).
        if (now() - job.lastTaken > timing.keepMs) throw new ApiError(410, "upload_expired");
        if (!job.waiting) {
          job.waiting = true;
          this.changed();
        }
        await this.pause(timing.retryMs);
      } finally {
        clearTimeout(timer);
        if (job.abort === ctl) job.abort = undefined;
      }
    }
  }

  /** Until the browser is online again, or `ms`. */
  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      const t = setTimeout(done, ms);
      this.wake = done;
    });
  }

  /** The chip's words for a failed upload: an unknown upload is a restart (another `boot`) or its time ran out. */
  private failure(job: Job, e: unknown): string {
    if (e instanceof ApiError && e.code === "upload_not_found") {
      const boot = (e.body as { boot?: unknown } | undefined)?.boot;
      return typeof boot === "string" && job.boot !== undefined && boot !== job.boot
        ? BIG_RESTARTED_TEXT
        : BIG_EXPIRED_TEXT;
    }
    return errorText(e);
  }
}

const UNDER_WAY: ReadonlySet<BigEntry["state"]> = new Set(["queued", "sending", "finishing"]);

/**
 * Whether a new-chat screen goes on with the conversation a new chat's big upload made (#376 plan v2 P8, review 2) —
 * read from the server afresh (`read`: never a cached list; another tab may have sent or removed its file meanwhile):
 * - no: it is gone (404 or 403, or another refusal), or anything was sent to it (it is no new chat's any more), or none
 *   of that new chat's big uploads is left — none under way here, and none of their files unsent in the list;
 * - yes otherwise. One under way when the list was asked for and still that new chat's once it came (not failed, not
 *   taken out, not sent) counts as left even if it finished meanwhile — its file may be newer than the list.
 * A read that fails for a break (`isBreak`: the network, the server busy or restarting — 408, 429 and 5xx too) is not
 * an answer: read again after `retryMs` while the screen is there (`stopped`: then `stopped: true`, decided nothing).
 * The screen's send waits for the answer meanwhile, and its chips under way are shown at once.
 */
export async function goesOn(o: {
  conversationId: string;
  uploads: Pick<BigUploads, "newChatUploads" | "list">;
  read: () => Promise<readonly UploadedFile[]>;
  retryMs?: number;
  stopped?: () => boolean;
}): Promise<{ goesOn: boolean; list?: readonly UploadedFile[]; stopped?: true }> {
  const underWay = () =>
    new Set(o.uploads.list().flatMap((e) => (UNDER_WAY.has(e.state) ? [e.uploadId] : [])));
  for (;;) {
    const wasUnderWay = underWay();
    let list: readonly UploadedFile[];
    try {
      list = await o.read();
    } catch (e) {
      const brief =
        isBreak(e) || (e instanceof ApiError && (e.status === 408 || e.status === 429 || e.status >= 500));
      if (!brief) return { goesOn: false };
      if (o.stopped?.()) return { goesOn: false, stopped: true };
      await new Promise((r) => setTimeout(r, o.retryMs ?? 2000));
      if (o.stopped?.()) return { goesOn: false, stopped: true };
      continue;
    }
    if (list.some((f) => f.messageId !== null)) return { goesOn: false, list };
    // Its uploads now: one failed, taken out or sent meanwhile is no longer that new chat's.
    const mine = o.uploads.newChatUploads(o.conversationId);
    const now = underWay();
    const unsent = list.some((f) => f.uploadId !== null && mine.has(f.uploadId.split(":")[0]!));
    const left = [...mine].some((id) => wasUnderWay.has(id) || now.has(id));
    return { goesOn: unsent || left, list };
  }
}

/** The signed-in account's big uploads (`AccountData`); none outside it (tests of single screens). */
export const BigUploadsContext = createContext<BigUploads | null>(null);
export const useBigUploads = (): BigUploads | null => useContext(BigUploadsContext);
