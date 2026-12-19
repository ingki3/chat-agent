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
 * - `reading`: the first read is on its way — nothing is sent meanwhile, and picked files wait (their places are
 *   counted once it is known).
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
  readFiles: (conversationId: string) => Promise<readonly UploadedFile[]>;
  /** Whether the server has any message of the conversation. */
  readHasMessages: (conversationId: string) => Promise<boolean>;
  uploads: Pick<BigUploads, "newChatUploads" | "list" | "forgetNewChat">;
  /** The account's messages on their way (#308 `Outbox.snapshot`). */
  outgoing: () => readonly Outgoing[];
  isDeleted: (conversationId: string) => boolean;
  /** The account is gone (signed out, another one): a read stops. */
  closed: () => boolean;
  /** The one write of the conversation's list to the page's cache (`["files", id]`), newest read only. */
  writeList: (conversationId: string, list: readonly UploadedFile[]) => void;
  /** Pause before a read that failed for a break is read again. */
  retryMs?: number;
};

/**
 * The one write of a conversation's list to the page's cache (`["files", id]`) by its new-chat target (review 3, P2):
 * a read of it the page started before — whose answer would be older — is cancelled first, so it never lands after.
 */
export function writeFilesList(qc: QueryClient, conversationId: string, list: readonly UploadedFile[]): void {
  void qc.cancelQueries({ queryKey: ["files", conversationId] });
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
  /** This new chat's uploads, as the account's uploads keep them once the read came (failed, taken out, sent: gone). */
  mine: ReadonlySet<string>;
  /** Uploads under way when the read was asked for, or now. */
  underWay: ReadonlySet<string>;
  outgoing: readonly Outgoing[];
}): boolean {
  if (o.read.gone || o.read.hasMessages) return false;
  if (o.outgoing.some((e) => e.target === o.conversationId && e.state !== "refused")) return false;
  if (o.read.list.some((f) => f.messageId !== null)) return false;
  const unsent = o.read.list.some((f) => f.uploadId !== null && o.mine.has(uploadOf(f.uploadId)));
  return unsent || [...o.mine].some((id) => o.underWay.has(id));
}

type Answer = { seq: number; read: TargetRead; goesOn: boolean };

/**
 * The owner (one per new-chat screen). Reads are numbered: only one newer than the last applied changes the state or
 * the cache, and none after `close` (the screen gone). A read failing for a break is read again after `retryMs` — it
 * is not an answer — while the screen is there (the first read) or the account is (a read a send waits for).
 */
export class NewChatTarget {
  state: TargetState;
  private seq = 0;
  private applied = 0;
  private isClosed = false;
  private committed = false;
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

  /** The first read (the screen opened). Its answer is the first decision — unless a newer read came first. */
  open(): void {
    const c = this.candidate;
    if (c === undefined) return;
    void this.read(c, () => this.isClosed || this.d.closed()).then((a) => {
      if (a) this.apply(c, a);
    });
  }

  /** The screen is gone: no read changes anything any more (nothing is given up either — the next screen reads). */
  close(): void {
    this.isClosed = true;
  }

  /** The pair is fixed (a send or an upload went to it): never chosen again. */
  get fixed(): boolean {
    return this.committed;
  }

  /**
   * Right before the first send (or 🔬 question) of a screen going on with the conversation: read afresh. The pair
   * still holds — the rule, every file of the send unsent there, every file unsent there shown or in the send — `go`
   * (fixed from now on). Otherwise nothing is to be sent: `drop` — the send's files no longer unsent there; the screen
   * shows the new read (its chips of that conversation go when it no longer goes on with it). Never another target.
   */
  async forSend(
    fileIds: readonly string[],
    shown: readonly string[],
  ): Promise<"go" | { drop: readonly string[] }> {
    const c = this.candidate;
    if (this.committed || c === undefined || this.state.kind === "own") return "go";
    if (this.state.kind === "reading") return { drop: [] };
    const a = await this.read(c, () => this.d.closed());
    if (!a) return { drop: [] };
    this.apply(c, a);
    const unsent = new Set(
      a.read.gone ? [] : a.read.list.filter((f) => f.messageId === null).map((f) => f.id),
    );
    const sending = new Set([...fileIds, ...shown]);
    const holds =
      a.goesOn && fileIds.every((id) => unsent.has(id)) && [...unsent].every((id) => sending.has(id));
    if (!holds) return { drop: fileIds.filter((id) => !unsent.has(id)) };
    this.committed = true;
    return "go";
  }

  /**
   * Right before the first upload of a screen going on with the conversation (its file has no id yet): read afresh —
   * still `goesOn` (fixed from now on), or `own` (this screen's own conversation takes the file).
   */
  async forUpload(): Promise<"goesOn" | "own"> {
    const c = this.candidate;
    if (c === undefined) return "own";
    if (this.committed) return this.state.kind === "goesOn" ? "goesOn" : "own";
    const a = await this.read(c, () => this.d.closed());
    if (a) this.apply(c, a);
    if (this.state.kind !== "goesOn") return "own";
    this.committed = true;
    return "goesOn";
  }

  /** A send or an upload went to its own conversation: fixed (a later answer of an older read changes nothing). */
  fixOwn(): void {
    this.committed = true;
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

  /** Newest read only, the screen there: the cache, then the state (its listeners: the screen and its composer). */
  private apply(c: string, a: Answer): void {
    if (this.isClosed || a.seq <= this.applied) return;
    this.applied = a.seq;
    if (!a.read.gone) this.d.writeList(c, a.read.list);
    // Fixed to it (a send or an upload went there): it stays the pair whatever a later read says.
    if (this.committed && this.state.kind === "goesOn" && !a.read.gone) {
      this.set({ kind: "goesOn", conversationId: c, list: a.read.list });
      return;
    }
    if (this.committed && this.state.kind === "own") return;
    if (a.goesOn && !a.read.gone) this.set({ kind: "goesOn", conversationId: c, list: a.read.list });
    else {
      // No new chat goes on with it any more.
      this.d.uploads.forgetNewChat(c);
      this.set({ kind: "own" });
    }
  }

  private set(s: TargetState): void {
    this.state = s;
    for (const fn of [...this.listeners]) fn();
  }
}
