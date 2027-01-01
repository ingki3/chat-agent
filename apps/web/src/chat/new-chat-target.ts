import type { UploadedFile } from "@agentlee/shared";
import { ApiError } from "../api.js";
import { isBreak, uploadOf, type BigUploads, type FileLists } from "./big-upload.js";
import type { Outgoing } from "./outbox.js";

/**
 * Which conversation a new-chat screen goes on with, and what of it its composer shows and sends — one owner of the
 * pair (#376 review 3, plan `NewChatTarget`): a new chat's big upload made a conversation and something of it is left
 * there (plan v2 P8); this decides, from one fresh read, whether this screen goes on with it. What the conversation
 * holds is never kept here: the account's list of it is the one (#376 U3 I3-4).
 * - `own`: a conversation of its own (no such conversation, or decided so) — as ever.
 * - `reading`: the first read is on its way — nothing is sent meanwhile; picked files wait for where they go
 *   (`forFiles`, review 4 — their places counted on its read).
 * - `goesOn`: that conversation.
 */
export type TargetState =
  { kind: "own" } | { kind: "reading"; conversationId: string } | { kind: "goesOn"; conversationId: string };

/** One read of the conversation: gone (404·403, or refused otherwise), or its files and whether it has messages. */
export type TargetRead =
  { gone: true } | { gone: false; list: readonly UploadedFile[]; hasMessages: boolean };

export type TargetDeps = {
  /**
   * The account's lists (#376 U3 I3-4): every read of the conversation's list is numbered there and answers with the
   * newest one — the one in the page's cache, the one a decision is made on.
   */
  lists: Pick<FileLists, "read" | "latest" | "tick">;
  /** Whether the server has any message of the conversation. */
  readHasMessages: (conversationId: string, signal?: AbortSignal) => Promise<boolean>;
  uploads: Pick<BigUploads, "newChatUploads" | "list" | "forgetNewChat">;
  /** The account's messages on their way (#308 `Outbox.snapshot`). */
  outgoing: () => readonly Outgoing[];
  /**
   * Files of those messages (`Outbox.heldFiles`): a refused one's come back with it from the tray, not as chips — they
   * are not missing from a send (review 4).
   */
  held: () => ReadonlySet<string>;
  isDeleted: (conversationId: string) => boolean;
  /** The account is gone (signed out, another one): a read stops. */
  closed: () => boolean;
  /** Its decision is no longer under way (the account may let the new chat's slot go). */
  idle?: () => void;
  /** Pause before a read that failed for a break is read again. */
  retryMs?: number;
};

const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "sending", "finishing"]);

/**
 * The rule (spec ⑤, review 2 and 3): go on with the conversation only if it is there, has no message at all — none on
 * the server, none of this account's on its way there (a send definitely refused does not count: its text and files
 * came back to be sent again) — and something of this new chat is left: one of its uploads under way (when the read
 * was asked for, or now — one that finished meanwhile may be newer than the list), or one of its files unsent there.
 */
export function goesOnWith(o: {
  conversationId: string;
  read: TargetRead;
  /**
   * This screen's files went there (review 4): it is this screen's conversation as one a file made is — nothing else
   * of the new chat need be left, but it is still checked for messages.
   */
  pinned?: boolean;
  /** This new chat's uploads, as the account's uploads keep them once the read came (failed, taken out, sent: gone). */
  mine: ReadonlySet<string>;
  /** Uploads under way when the read was asked for, or now. */
  underWay: ReadonlySet<string>;
  outgoing: readonly Outgoing[];
}): boolean {
  if (o.read.gone || o.read.hasMessages) return false;
  if (o.outgoing.some((e) => e.target === o.conversationId && e.state !== "refused")) return false;
  if (o.read.list.some((f) => f.messageId !== null)) return false;
  if (o.pinned) return true;
  const unsent = o.read.list.some((f) => f.uploadId !== null && o.mine.has(uploadOf(f.uploadId)!));
  return unsent || [...o.mine].some((id) => o.underWay.has(id));
}

type Answer = { seq: number; read: TargetRead; goesOn: boolean };

/** Where this screen's files go: that conversation, with its newest list — or this screen's own conversation. */
export type FilesTo = { goesOn: true; list: readonly UploadedFile[] } | { goesOn: false };

/**
 * The owner (one per new chat, held by the account from its decision through its conversation's making — #376 U3: a
 * screen back meanwhile goes on with the same; once both are over and no screen is open, it goes, and the next screen
 * decides afresh). Three states, each with one lifetime (review 4):
 * - the screen's view (`state`, its listeners): from `open` to `close` — only an answer newer than the last applied
 *   changes it, and none after `close` (`open` again — React's StrictMode — starts a new lifetime: a read of an
 *   earlier one changes nothing; a decision under way is the new lifetime's read, and if it is cut the screen reads);
 * - where its files go (`forFiles`): decided once, by a fresh read right before the first of them — whether the screen
 *   is still there or not (a file picked is the account's to put somewhere); pinned to that conversation, or its own;
 * - its first message (`forSend`, then `sent`): checked by a fresh read right before it is queued — every time until
 *   one is queued (an edit stopping it, or its refusal before its request, leaves it unchecked).
 * Answers are numbered on the account's clock; every decision is made on the newest list of the conversation. A read
 * failing for a break is read again after `retryMs` — it is not an answer — while what waits for it is there: the
 * screen (its first read, a send's), the account (a file's).
 */
export class NewChatTarget {
  state: TargetState;
  /** The newest answer applied to the view. */
  private applied = 0;
  private life = 0;
  /** The lifetime whose first read is on its way. */
  private looking: number | undefined;
  private isClosed = false;
  /** Where its files go, once decided. */
  private decided: { goesOn: boolean } | undefined;
  private deciding: Promise<FilesTo> | undefined;
  /** Cuts the decision's read once nothing waits for it any more (#376 U3 I3-2). */
  private cut: AbortController | undefined;
  /** What waits for the decision under way: files on their way somewhere (each one's ✕ lets go). */
  private waiters = 0;
  private isSent = false;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly candidate: string | undefined,
    private readonly d: TargetDeps,
  ) {
    this.state = candidate === undefined ? { kind: "own" } : { kind: "reading", conversationId: candidate };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  snapshot = (): TargetState => this.state;

  /**
   * The screen is there (again): its first read. Its answer is the first decision — unless a newer one came first. A
   * decision under way (a screen back before it came, #376 U3): that one is the read — it lands on this screen. One
   * made already (while every screen was away — #376 U3 review 2): the state is it, nothing is read again.
   */
  open(): void {
    this.isClosed = false;
    ++this.life;
    if (this.candidate === undefined || this.deciding || this.decided !== undefined || this.isSent) return;
    this.look();
  }

  /** The screen is gone: no read changes the view any more (nothing is given up either — the next screen reads). */
  close(): void {
    this.isClosed = true;
  }

  /** Where files picked now go is not decided yet: they wait for `forFiles` (their places counted on its list). */
  get unsettled(): boolean {
    return (
      this.candidate !== undefined && !this.isSent && this.decided === undefined && this.state.kind !== "own"
    );
  }

  /** Its decision is under way (the new chat's slot is kept for a screen back meanwhile — #376 U3). */
  get busy(): boolean {
    return this.deciding !== undefined;
  }

  /**
   * Right before the first send (or 🔬 question) of a screen going on with the conversation — every time until one is
   * queued: read afresh. The pair still holds — the rule, every file of the send unsent there, every file unsent there
   * shown, in the send or held by a message on its way — `go` (the composer then queues it: `sent`). Otherwise nothing
   * is to be sent: `drop` — the send's files no longer unsent there; the screen shows the new read (its chips of that
   * conversation go when it no longer goes on with it). Never another target. The screen gone meanwhile: nothing was
   * stored — the read stops.
   */
  async forSend(
    fileIds: readonly string[],
    shown: readonly string[],
  ): Promise<"go" | { drop: readonly string[] }> {
    const c = this.candidate;
    if (c === undefined || this.isSent || this.state.kind === "own") return "go";
    if (this.state.kind === "reading") return { drop: [] };
    const life = this.life;
    const a = await this.read(c, () => this.isClosed || life !== this.life || this.d.closed());
    if (!a) return { drop: [] };
    this.apply(c, a);
    const unsent = new Set(
      a.read.gone ? [] : a.read.list.filter((f) => f.messageId === null).map((f) => f.id),
    );
    const accounted = new Set([...fileIds, ...shown, ...this.d.held()]);
    const holds =
      a.goesOn &&
      this.state.kind === "goesOn" &&
      fileIds.every((id) => unsent.has(id)) &&
      [...unsent].every((id) => accounted.has(id));
    return holds ? "go" : { drop: fileIds.filter((id) => !unsent.has(id)) };
  }

  /** The first message is queued (its check passed, the composer unchanged): the pair is fixed from now on. */
  sent(): void {
    this.isSent = true;
  }

  /** That message was refused before its request (nothing of it reached the server): the next one is checked again. */
  sendRefused(): void {
    this.isSent = false;
  }

  /**
   * Its conversation found deleted by what a 🔬 question was answered (#687): this screen's own from now on — the next
   * press starts there, with nothing left to stop it for.
   */
  gone(): void {
    this.isSent = false;
    if (this.state.kind === "goesOn") this.leave(this.state.conversationId);
  }

  /**
   * Where a file of this screen goes (an upload, or the conversation a send is made in): decided once — the first time,
   * by a fresh read (one for every file picked meanwhile): still `goesOn` (pinned: files go there from now on), or this
   * screen's own conversation. Decided by that read itself, whether the screen is there or not (review 4: never by an
   * older view). The first message queued: where it went.
   */
  forFiles(signal?: AbortSignal): Promise<FilesTo> {
    const c = this.candidate;
    if (c === undefined) return Promise.resolve({ goesOn: false });
    if (this.isSent || this.decided !== undefined || this.state.kind === "own")
      return Promise.resolve(this.where());
    if (!this.deciding) {
      const cut = new AbortController();
      this.cut = cut;
      this.waiters = 0;
      this.deciding = this.decide(c, cut.signal);
      void this.deciding.then(
        () => this.over(cut),
        () => this.over(cut),
      );
    }
    // Each file waiting for it (#376 U3 I3-2): ✕ ends its wait at once; the last one gone, the read is cut (and not
    // read again) and let go at once — nothing decided, the next file reads afresh.
    const deciding = this.deciding;
    const cut = this.cut!;
    this.waiters++;
    return new Promise<FilesTo>((resolve, reject) => {
      let done = false;
      const leave = (cancelled: boolean) => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        if (--this.waiters === 0 && cancelled && this.cut === cut) {
          cut.abort();
          this.over(cut);
        }
        return true;
      };
      const onAbort = () => {
        if (leave(true)) reject(new DOMException("cut", "AbortError"));
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      deciding.then(
        (v) => leave(false) && resolve(v),
        (e: unknown) => leave(false) && reject(e),
      );
    });
  }

  /**
   * The decision `cut` is over (answered, or cut): no longer under way. Cut with nothing decided while a screen is open
   * and still reading — a screen back took it for its first read (#376 U3): that screen reads now.
   */
  private over(cut: AbortController): void {
    if (this.cut !== cut) return;
    this.cut = undefined;
    this.deciding = undefined;
    if (
      this.decided === undefined &&
      !this.isClosed &&
      this.state.kind === "reading" &&
      this.looking !== this.life
    )
      this.look();
    this.d.idle?.();
  }

  /** As decided (or, its first message queued, as the screen showed it) — with the newest list there is. */
  private where(): FilesTo {
    const goes = this.isSent ? this.state.kind === "goesOn" : this.decided?.goesOn === true;
    return goes ? { goesOn: true, list: this.d.lists.latest(this.candidate!) ?? [] } : { goesOn: false };
  }

  /** The screen's first read in this lifetime. */
  private look(): void {
    const c = this.candidate!;
    const life = this.life;
    this.looking = life;
    const gone = () => this.isClosed || life !== this.life;
    void this.read(c, () => gone() || this.d.closed()).then((a) => {
      if (this.looking === life) this.looking = undefined;
      if (a && !gone()) this.apply(c, a);
    });
  }

  private async decide(c: string, signal: AbortSignal): Promise<FilesTo> {
    const a = await this.read(c, () => this.d.closed() || signal.aborted, signal);
    // Cut, or the account gone: nothing decided — nothing goes anywhere.
    if (!a) return { goesOn: false };
    // The screen there: the view decides — this read's, or a newer one's applied meanwhile (a send's check). The
    // screen gone: this read decides.
    if (!this.isClosed) this.apply(c, a);
    const goes = this.isClosed ? a.goesOn : this.state.kind === "goesOn";
    this.decided = { goesOn: goes };
    // The state is the decision from now on (#376 U3 review 2), the screen there or not: a screen back meanwhile shows
    // where its files go — never the conversation it no longer goes on with, never read again.
    if (!this.isSent)
      if (goes) {
        if (this.state.kind !== "goesOn") this.set({ kind: "goesOn", conversationId: c });
      } else if (this.state.kind !== "own") {
        this.d.uploads.forgetNewChat(c);
        this.set({ kind: "own" });
      }
    return this.where();
  }

  private async read(c: string, stopped: () => boolean, signal?: AbortSignal): Promise<Answer | undefined> {
    for (;;) {
      const seq = this.d.lists.tick();
      const asked = this.underWay();
      let read: TargetRead;
      try {
        if (signal?.aborted) return undefined;
        const both = Promise.all([this.d.lists.read(c, signal), this.d.readHasMessages(c, signal)]);
        // Cut (nothing waits for it any more): over at once, whether its requests stop or not.
        both.catch(() => {});
        const [, hasMessages] = await (signal
          ? Promise.race([
              both,
              new Promise<never>((_, reject) =>
                signal.addEventListener("abort", () => reject(new DOMException("cut", "AbortError")), {
                  once: true,
                }),
              ),
            ])
          : both);
        if (signal?.aborted) return undefined;
        // Decided on the newest list there is (#376 U3: one that landed while this read waited for its other half — a
        // file removed or sent there since), never on this read's own if it is older — none: closed to this account since
        // (#499), as a break: read again, and that answer decides.
        const list = this.d.lists.latest(c);
        if (!list) throw new ApiError(0, "unknown");
        read = { gone: false, list, hasMessages };
      } catch (e) {
        // Cut (nothing waits for it any more): no answer, not read again.
        if (signal?.aborted) return undefined;
        const brief =
          isBreak(e) || (e instanceof ApiError && (e.status === 408 || e.status === 429 || e.status >= 500));
        if (!brief) read = { gone: true };
        else {
          if (stopped()) return undefined;
          await new Promise((r) => setTimeout(r, this.d.retryMs ?? 2000));
          if (stopped()) return undefined;
          continue;
        }
      }
      const underWay = new Set([...asked, ...this.underWay()]);
      const goesOn =
        !this.d.isDeleted(c) &&
        goesOnWith({
          conversationId: c,
          read,
          pinned: this.decided?.goesOn === true,
          mine: this.d.uploads.newChatUploads(c),
          underWay,
          outgoing: this.d.outgoing(),
        });
      return { seq, read, goesOn };
    }
  }

  private underWay(): Set<string> {
    return new Set(this.d.uploads.list().flatMap((e) => (UNDER_WAY.has(e.state) ? [e.uploadId] : [])));
  }

  /** Newest answer only, the screen there: the state. */
  private apply(c: string, a: Answer): void {
    if (this.isClosed || a.seq <= this.applied) return;
    this.applied = a.seq;
    // Its first message went there: it stays the pair whatever a later read says. Its own conversation: never that one
    // again.
    if (this.isSent || this.state.kind === "own") return;
    if (a.goesOn) {
      if (this.state.kind !== "goesOn") this.set({ kind: "goesOn", conversationId: c });
    } else this.leave(c);
  }

  /** No new chat goes on with it any more; this screen's files go to its own conversation from now on. */
  private leave(c: string): void {
    this.decided = { goesOn: false };
    this.d.uploads.forgetNewChat(c);
    this.set({ kind: "own" });
  }

  private set(s: TargetState): void {
    this.state = s;
    for (const fn of [...this.listeners]) fn();
  }
}
