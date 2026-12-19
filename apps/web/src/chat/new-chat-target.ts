import type { QueryClient } from "@tanstack/react-query";
import type { UploadedFile } from "@agentlee/shared";
import { ApiError } from "../api.js";
import { isBreak, type BigUploads } from "./big-upload.js";
import type { Outgoing } from "./outbox.js";

/**
 * Which conversation a new-chat screen goes on with, and what of it its composer shows and sends — one owner of the
 * pair (#376 review 3, plan `NewChatTarget`): a new chat's big upload made a conversation and something of it is left
 * there (plan v2 P8); this decides, from one fresh read, whether this screen goes on with it.
 * - `own`: a conversation of its own (no such conversation, or decided so) — as ever.
 * - `reading`: the first read is on its way — nothing is sent meanwhile; picked files wait for where they go
 *   (`forFiles`, review 4 — their places counted on its read).
 * - `goesOn`: that conversation, with its list as read.
 */
export type TargetState =
  | { kind: "own" }
  | { kind: "reading"; conversationId: string }
  | { kind: "goesOn"; conversationId: string; list: readonly UploadedFile[] };

/** One read of the conversation: gone (404·403, or refused otherwise), or its files and whether it has messages. */
export type TargetRead =
  { gone: true } | { gone: false; list: readonly UploadedFile[]; hasMessages: boolean };

export type TargetDeps = {
  readFiles: (conversationId: string, signal?: AbortSignal) => Promise<readonly UploadedFile[]>;
  /** Whether the server has any message of the conversation. */
  readHasMessages: (conversationId: string) => Promise<boolean>;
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
  /**
   * The one write of the conversation's list to the page's cache (`["files", id]`), newest read only — `older`: the
   * page's read on its way started before it (`writeFilesList`).
   */
  writeList: (conversationId: string, list: readonly UploadedFile[], older: boolean) => void;
  /** Pause before a read that failed for a break is read again. */
  retryMs?: number;
};

/**
 * The one write of a conversation's list to the page's cache (`["files", id]`) by its new-chat target (review 3, P2):
 * the page's read of it on its way, when it started before (`older` — its answer would be older), is cancelled first,
 * so it never lands after; one started after is newer and lands after it (review 4).
 */
export function writeFilesList(
  qc: QueryClient,
  conversationId: string,
  list: readonly UploadedFile[],
  older = true,
): void {
  if (older) void qc.cancelQueries({ queryKey: ["files", conversationId] });
  qc.setQueryData(["files", conversationId], list);
}

const UNDER_WAY: ReadonlySet<string> = new Set(["queued", "sending", "finishing"]);
const uploadOf = (uploadId: string) => uploadId.split(":")[0]!;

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
  const unsent = o.read.list.some((f) => f.uploadId !== null && o.mine.has(uploadOf(f.uploadId)));
  return unsent || [...o.mine].some((id) => o.underWay.has(id));
}

type Answer = { seq: number; read: TargetRead; goesOn: boolean };

/** Where this screen's files go: that conversation, with its list as read — or this screen's own conversation. */
export type FilesTo = { goesOn: true; list: readonly UploadedFile[] } | { goesOn: false };

/**
 * The owner (one per new-chat screen). Three states, each with one lifetime (review 4):
 * - the screen's view (`state`, its listeners, the page's cache): from `open` to `close` — only a read newer than the
 *   last applied changes it, and none after `close` (`open` again — React's StrictMode — starts a new lifetime: a read
 *   of an earlier one changes nothing);
 * - where its files go (`forFiles`): decided once, by a fresh read right before the first of them — whether the screen
 *   is still there or not (a file picked is the account's to put somewhere); pinned to that conversation, or its own;
 * - its first message (`forSend`, then `sent`): checked by a fresh read right before it is queued — every time until
 *   one is queued (an edit stopping it, or its refusal before its request, leaves it unchecked).
 * Reads are numbered, the page's own reads of the list too (`pageRead`): the newest one landed is what the cache holds.
 * A read failing for a break is read again after `retryMs` — it is not an answer — while what waits for it is there:
 * the screen (its first read, a send's), the account (a file's).
 */
export class NewChatTarget {
  state: TargetState;
  private seq = 0;
  private applied = 0;
  /** The newest read whose list is in the page's cache (the target's or the page's own). */
  private landed = 0;
  /** The page's read of the list on its way (its number). */
  private pageSeq: number | undefined;
  private life = 0;
  private isClosed = false;
  /** Where its files go, once decided (with the list it was decided on). */
  private decided: FilesTo | undefined;
  private deciding: Promise<FilesTo> | undefined;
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

  /** The screen is there (again): its first read. Its answer is the first decision — unless a newer read came first. */
  open(): void {
    this.isClosed = false;
    const life = ++this.life;
    const c = this.candidate;
    if (c === undefined) return;
    const gone = () => this.isClosed || life !== this.life;
    void this.read(c, () => gone() || this.d.closed()).then((a) => {
      if (a && !gone()) this.apply(c, a);
    });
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
   * Where a file of this screen goes (an upload, or the conversation a send is made in): decided once — the first time,
   * by a fresh read (one for every file picked meanwhile): still `goesOn` (pinned: files go there from now on), or this
   * screen's own conversation. Decided by that read itself, whether the screen is there or not (review 4: never by an
   * older view). The first message queued: where it went.
   */
  forFiles(): Promise<FilesTo> {
    const c = this.candidate;
    if (c === undefined) return Promise.resolve({ goesOn: false });
    if (this.isSent || this.decided !== undefined || this.state.kind === "own")
      return Promise.resolve(this.where());
    return (this.deciding ??= this.decide(c).finally(() => (this.deciding = undefined)));
  }

  /**
   * The page's read of the conversation's list (its query's): numbered with this target's reads, so an answer of the
   * target's read started before it never replaces it in the cache (review 4).
   */
  async pageRead(c: string, signal?: AbortSignal): Promise<readonly UploadedFile[]> {
    const seq = ++this.seq;
    this.pageSeq = seq;
    try {
      const list = await this.d.readFiles(c, signal);
      // Cancelled (a newer write of the target's): it is not in the cache.
      if (!signal?.aborted) this.landed = Math.max(this.landed, seq);
      return list;
    } finally {
      if (this.pageSeq === seq) this.pageSeq = undefined;
    }
  }

  /** As decided (or, its first message queued, as the screen showed it): its list the newest the screen has. */
  private where(): FilesTo {
    const s = this.state;
    if (this.isSent) return s.kind === "goesOn" ? { goesOn: true, list: s.list } : { goesOn: false };
    if (this.decided?.goesOn !== true) return { goesOn: false };
    return s.kind === "goesOn" ? { goesOn: true, list: s.list } : this.decided;
  }

  private async decide(c: string): Promise<FilesTo> {
    const a = await this.read(c, () => this.d.closed());
    // The account gone: nothing goes anywhere.
    if (!a) return { goesOn: false };
    // The screen gone: its view stays as it was — this read decides.
    if (this.isClosed)
      this.decided = a.goesOn && !a.read.gone ? { goesOn: true, list: a.read.list } : { goesOn: false };
    else {
      // The screen there: the view decides — this read's, or a newer one's applied meanwhile (a send's check).
      this.apply(c, a);
      const s = this.state;
      this.decided = s.kind === "goesOn" ? { goesOn: true, list: s.list } : { goesOn: false };
    }
    return this.where();
  }

  private async read(c: string, stopped: () => boolean): Promise<Answer | undefined> {
    const seq = ++this.seq;
    for (;;) {
      const asked = this.underWay();
      let read: TargetRead;
      try {
        const [list, hasMessages] = await Promise.all([this.d.readFiles(c), this.d.readHasMessages(c)]);
        read = { gone: false, list, hasMessages };
      } catch (e) {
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

  /** Newest read only, the screen there: the cache (unless a newer read landed there), then the state. */
  private apply(c: string, a: Answer): void {
    if (this.isClosed || a.seq <= this.applied) return;
    this.applied = a.seq;
    if (!a.read.gone && a.seq > this.landed) {
      this.landed = a.seq;
      // The page's read on its way is cancelled first unless it is known to be newer (started after this one).
      this.d.writeList(c, a.read.list, !(this.pageSeq !== undefined && this.pageSeq > a.seq));
    }
    // Its first message went there: it stays the pair whatever a later read says (its list only).
    if (this.isSent) {
      if (this.state.kind === "goesOn" && !a.read.gone)
        this.set({ kind: "goesOn", conversationId: c, list: a.read.list });
      return;
    }
    // Its own conversation: never that one again.
    if (this.state.kind === "own") return;
    if (a.goesOn && !a.read.gone) this.set({ kind: "goesOn", conversationId: c, list: a.read.list });
    else {
      // No new chat goes on with it any more; this screen's files go to its own conversation from now on.
      this.decided = { goesOn: false };
      this.d.uploads.forgetNewChat(c);
      this.set({ kind: "own" });
    }
  }

  private set(s: TargetState): void {
    this.state = s;
    for (const fn of [...this.listeners]) fn();
  }
}
