import { createContext, useContext } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { FILE_LIMITS, type UploadedFile } from "@agentlee/shared";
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
 * answers with the file). A refusal of the server is not sent again — 410 and 507 are said by their status as it comes
 * (`api.ts`), and any other whose body was lost on the way is asked for again by the same request. The server drops an
 * upload an hour after the last piece it took (Q3 A). Until its start is known to be taken, the page ends it by the same
 * hour; from then on the server says so, and the page only ends one it cannot reach for `doubtMs`. Both are looked at
 * right before every request.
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

/**
 * The waits (#376): a piece's request, a start's or finish's, between tries, and the server's keep time (`keepMs`).
 * `doubtMs`: how long after the last answer the server may still hold a started upload. A piece whose answer was lost
 * may have been taken until `keepMs` after that answer, and is kept for `keepMs` from then; sent again it is not kept
 * longer, and no other piece goes before its answer — so twice, never more.
 */
export const BIG_TIMING = {
  pieceMs: 120_000,
  callMs: 60_000,
  retryMs: 5000,
  keepMs: 60 * 60_000,
  doubtMs: 2 * 60 * 60_000,
};

/** What the uploads use of the page (tests give their own). */
export type BigDeps = {
  api: Pick<typeof filesApi, "startBig" | "putPiece" | "finishBig" | "list">;
  digest: (data: ArrayBuffer) => Promise<ArrayBuffer>;
  now: () => number;
  /** The page's window: `online`/`offline`/`beforeunload` (none outside a browser). */
  window: Pick<Window, "addEventListener" | "removeEventListener"> | undefined;
  timing: typeof BIG_TIMING;
  /** The account's query cache (`AccountData`): its lists are written there (`["files", id]`) — one writer. */
  cache?: QueryClient | undefined;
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
  /** Cut on ✕: its wait for where it goes ends at once (#376 U3). */
  cut: AbortController;
  /** Its conversation, asked for as it is added (the new chat makes it on the first file, as for every upload). */
  where: Promise<string>;
  abort?: AbortController | undefined;
  /** The server's, from its start's answer: known once the start is known to be taken. */
  boot?: string | undefined;
  /** When its turn came, then when the page last heard that the start or a piece was taken. */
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

/**
 * The upload a file came with: its upload id — or, for an entry of a zip (`<the zip's upload id>:<n>`, #372), the
 * zip's. One upload may so hold several files; the zip's upload id stands for all of them. The one rule for every
 * check by upload (#376 U3 D1).
 */
export const uploadOf = (uploadId: string | null | undefined): string | undefined =>
  uploadId ? uploadId.split(":")[0] : undefined;

/**
 * The places a conversation's files hold (#376 U3 I3-3), one rule for the composer and the account: every file of the
 * list by its id — sent, made by the agent, a zip's entry alike — then each upload under way that has no file in it
 * yet (a zip with one entry there holds as many as are there). A failed one holds none (it is not under way).
 */
export function placesTaken(o: { list: readonly UploadedFile[]; underWay: Iterable<string> }): number {
  const stored = new Set(o.list.flatMap((f) => uploadOf(f.uploadId) ?? []));
  let n = new Set(o.list.map((f) => f.id)).size;
  for (const u of new Set(o.underWay)) if (!stored.has(u)) n++;
  return n;
}

/** A file by its kind alone ('M4A 파일'): what is said where its name is not known (#376 U3 review 3). */
export const kindName = (kind: string | null | undefined): string =>
  kind ? `${kind.toUpperCase()} 파일` : "파일";

/**
 * A name the server gave a file (#376 U3 review 6), on the account's clock (`FileLists.tick`): `from`, the number
 * taken as its request started (0: not known — a message's name, an answer numbered nowhere); `to`, the number taken
 * as it came. The server named it somewhere in between.
 */
export type NameHeard = { name: string; from: number; to: number };

/**
 * What the account knows of one file's name (#376 U3 review 6) — by time alone, never by what a name says (the server
 * may mask a name more or less, a chain of masks may join or split: no comparison of two names tells which is newer).
 */
export type NameState = {
  /** The name settled: the one shown (unless `unsure`). */
  name: string;
  /**
   * When it was settled: the number its request started at (0: a first name whose time is not known). A request started
   * after every name taken in had come settles a name; one started before is never newer than it by proof.
   */
  at: number;
  /** When the last name taken in came. */
  last: number;
  /** A name other than the settled one whose time proves nothing: none shown (its kind) until a new list settles it. */
  unsure: boolean;
  /** The names settled against (heard before the request that settled `name` started): older — they never reopen it. */
  old: ReadonlySet<string>;
  /** Every name heard. */
  seen: ReadonlySet<string>;
};

/**
 * The one rule for every name of a file (#376 U3 review 6) — a list's, a stored answer's, a finish asked again, a
 * message's: what is known once `h` is heard too, and whether a new list must be asked for (`recheck`).
 * - A request started after every name taken in had come (`from` > `last`): the server's newest word — it settles,
 *   the names before it are old.
 * - The settled name again, from a request overlapping it: still settled (its time taken in).
 * - A request started before the one that settled (`from` < `at`), or of a time not known, with a name settled against
 *   (or, of a time not known, one heard already): dropped — an old list never reopens what a newer one settled.
 * - Anything else — another name whose time proves nothing (a message's, an answer numbered nowhere, a request
 *   overlapping another): which is newest is not known — none shown (its kind), and a new list is asked for; its name
 *   settles it.
 */
export function hearName(s: NameState | undefined, h: NameHeard): { state: NameState; recheck: boolean } {
  if (!s)
    return {
      state: { name: h.name, at: h.from, last: h.to, unsure: false, old: new Set(), seen: new Set([h.name]) },
      recheck: false,
    };
  const seen = s.seen.has(h.name) ? s.seen : new Set([...s.seen, h.name]);
  if (h.from > s.last) {
    const old = new Set(s.seen);
    old.delete(h.name);
    return { state: { name: h.name, at: h.from, last: h.to, unsure: false, old, seen }, recheck: false };
  }
  const earlier = h.from < s.at || h.from === 0;
  if (earlier && (h.name === s.name || s.old.has(h.name) || (h.from === 0 && s.seen.has(h.name))))
    return { state: s, recheck: false };
  const last = Math.max(s.last, h.to);
  if (h.name === s.name && !s.unsure) return { state: { ...s, last }, recheck: false };
  return { state: { ...s, last, unsure: true, seen }, recheck: true };
}

/** The name to show by what is known (#376 U3 review 6): the settled one — undefined while it is not sure (its kind). */
export const shownName = (s: NameState | undefined): string | undefined =>
  s && !s.unsure ? s.name : undefined;

type Change = { seq: number } & ({ saved: UploadedFile } | { sent: ReadonlySet<string>; messageId: string });

/**
 * The account's list of each conversation (#376 U3 I3-4) — the one owner of what a conversation holds, for every
 * screen and the account's uploads alike: numbered on one clock — a read when it starts, a change (stored, sent) when
 * it is confirmed. Only a read started after the one held replaces it, and the changes before it go (that read has
 * them). Files removed and uploads cancelled on the server are out for the account's life, whatever list or answer
 * names them later (a read started before, a late answer). Every read answers with the newest list (its own or newer,
 * the changes since in it), so whatever decides on it — a send's check, where files go, the places, a chip's name —
 * never goes by an older one; and that list is the only one written to the cache. A file named again in a newer list
 * (its name masked since) keeps the list's name; one stored again with a message (a finish asked again) is sent.
 * A file's name on screen is one, kept here by its id (`nameFor`, #376 U3 reviews 2–6): the newest the server gave it —
 * every name heard (a list's, an answer's, a message's) by one rule (`hearName`: by when its request started and its
 * answer came, never by what a name says), never back to an older one; another name whose time proves nothing, none
 * (its kind) and the list read again (`recheck`) — its name settles it. A file gone from a later list (removed
 * elsewhere) keeps the newest name it had, never the one a chip or a message was given first. Every place that names
 * a file — the lists here (and the cache), a chip, a message, a note — asks by its id when it is drawn, and hears of a
 * new name (`subscribe`): none keeps a name of its own.
 */
export class FileLists {
  private clock = 0;
  private readonly held = new Map<
    string,
    { seq: number; list: readonly UploadedFile[] | undefined; changes: Change[] }
  >();
  /** Files removed (their delete or their upload's cancel confirmed). */
  private readonly gone = new Set<string>();
  /** Uploads cancelled on the server: none of their files is there (U1), whatever answer names one later. */
  private readonly cancelledIds = new Set<string>();
  /** Each file's name (#376 U3 reviews 2–6): what is known of the newest the server gave it, by `hearName`. */
  private readonly names = new Map<string, NameState>();
  /** Each named file's conversation: where its list is read again when its name is not sure (#376 U3 review 6). */
  private readonly where = new Map<string, string>();
  /** The lists read again for a name not sure (#376 U3 review 6), by conversation: one at a time, `again` once more. */
  private readonly rechecks = new Map<string, { again: boolean }>();
  /** Counted up by `clear`: a read again asked for before it never starts after. */
  private generation = 0;
  private readonly listeners = new Set<() => void>();
  private ver = 0;

  constructor(
    private readonly d: {
      read: (conversationId: string, signal?: AbortSignal) => Promise<readonly UploadedFile[]>;
      write?: ((conversationId: string, list: readonly UploadedFile[]) => void) | undefined;
    },
  ) {}

  /** The account's clock: the next number. */
  tick = (): number => ++this.clock;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** Changes on every change of any list (`useSyncExternalStore`). */
  version = (): number => this.ver;

  /**
   * A read of the conversation's list: the newest list once it is in (never older than this read). `via`: the page's
   * own call of it (a composer's — the same server read, numbered here all the same).
   */
  async read(
    conversationId: string,
    signal?: AbortSignal,
    via: (conversationId: string, signal?: AbortSignal) => Promise<readonly UploadedFile[]> = this.d.read,
  ): Promise<readonly UploadedFile[]> {
    const seq = this.tick();
    const generation = this.generation;
    const got = await via(conversationId, signal);
    // The account closed meanwhile (`clear`, #376 U3 review 7): its answer is given back, never taken in — the lists,
    // the names and the cache it emptied stay empty.
    if (generation !== this.generation) return got;
    // The conversation closed meanwhile (`drop`, #499) and not read since: not taken in, nor given to who waits for it
    // — as a read never answered (`isBreak`): whoever needs the list reads it again, and that answer decides.
    const dropped = this.held.get(conversationId);
    if (dropped && !dropped.list && dropped.seq > seq) throw new ApiError(0, "unknown");
    const came = this.tick();
    let renamed = false;
    for (const f of got)
      renamed = this.hear(f.id, { name: f.name, from: seq, to: came }, conversationId) || renamed;
    const at = this.at(conversationId);
    if (seq > at.seq) {
      at.seq = seq;
      at.list = got;
      at.changes = at.changes.filter((c) => c.seq > seq);
    }
    // A new list, or a newer name from an older read (its list held already — a later read came in first, #376 U3
    // review 3): every place that names one of its files hears of it.
    if (at.seq === seq || renamed) this.publish(conversationId);
    return this.view(conversationId) ?? got;
  }

  /** The newest list of the conversation (undefined: none read yet). */
  latest(conversationId: string): readonly UploadedFile[] | undefined {
    return this.view(conversationId);
  }

  /**
   * The newest list of the conversation if it is from a read started after `seq` (a number of this clock) — undefined
   * otherwise: whoever needs a list as fresh as that reads one.
   */
  since(conversationId: string, seq: number): readonly UploadedFile[] | undefined {
    const at = this.held.get(conversationId);
    return at && at.seq > seq ? this.view(conversationId) : undefined;
  }

  /**
   * The newest list of the conversation — or, none read here yet, `fallback` (a screen's list of its own: a composer
   * outside an account) with what was confirmed since.
   */
  view(conversationId: string, fallback?: readonly UploadedFile[]): readonly UploadedFile[] | undefined {
    const at = this.held.get(conversationId);
    const given = at?.list ? undefined : fallback;
    const base = at?.list ?? fallback;
    if (!base) return undefined;
    let out = base.filter((f) => this.stands(f));
    for (const c of at?.changes ?? []) {
      if ("saved" in c) {
        const i = out.findIndex((f) => f.id === c.saved.id);
        if (i < 0) out.push(c.saved);
        else if (c.saved.messageId !== null && out[i]!.messageId === null)
          out[i] = { ...out[i]!, messageId: c.saved.messageId };
      } else
        out = out.map((f) =>
          c.sent.has(f.id) && f.messageId === null ? { ...f, messageId: c.messageId } : f,
        );
    }
    // Each by its one name (#376 U3 review 3): an answer stored late never names a file again in the list.
    return out
      .filter((f) => this.stands(f))
      .map((f) => {
        const name = this.nameFor(f.id, conversationId, given) ?? kindName(f.kind);
        return name === f.name ? f : { ...f, name };
      });
  }

  /**
   * A file as the newest list of its conversation has it (its name, whether it is sent) — undefined once removed or
   * its upload cancelled. Not in that list: as given, by its newest name (`nameOf`). `fallback`: as for `view`.
   */
  now(file: UploadedFile, fallback?: readonly UploadedFile[]): UploadedFile | undefined {
    if (!this.stands(file)) return undefined;
    const row = this.view(file.conversationId, fallback)?.find((f) => f.id === file.id);
    if (!row) return { ...file, name: this.nameFor(file.id) ?? kindName(file.kind) };
    return row.messageId === null && file.messageId !== null ? { ...row, messageId: file.messageId } : row;
  }

  /**
   * The file's name to show (#376 U3 reviews 2–6) — the one rule for every place that names a file: by its id, the
   * newest the server gave it (`hearName`). A screen alone (no account list of `conversationId` read here): its own
   * list (`fallback`) by the same rule. Undefined: never had here, or which is the newest not known — the caller names
   * its kind, or counts it, never a name kept elsewhere.
   */
  nameFor(fileId: string, conversationId?: string, fallback?: readonly UploadedFile[]): string | undefined {
    const own =
      conversationId !== undefined && fallback && !this.held.get(conversationId)?.list
        ? fallback.find((f) => f.id === fileId)?.name
        : undefined;
    return this.nameWith(fileId, own);
  }

  /**
   * A file named somewhere else too (#376 U3 reviews 4–6) — a message's file, as the server gave it with the message
   * (`heardIn` takes that name in): the name to show by the same rule (`hearName`, its time not known) with the
   * account's — its own when the account never had the file; undefined when it is not the settled name and not one
   * settled against (its kind, until the list read again settles it).
   */
  nameWith(fileId: string, given: string | null | undefined): string | undefined {
    const n = this.names.get(fileId);
    if (!n) return given ?? undefined;
    if (given == null) return shownName(n);
    return shownName(hearName(n, { name: given, from: 0, to: Infinity }).state);
  }

  /**
   * A message's file as the server named it with the message (#376 U3 reviews 5 and 6): heard like every other name
   * (its request's start not known), once. Not the settled name and not one settled against: neither is shown, here and
   * everywhere, and its conversation's list (`conversationId`, else the one it was listed in) is read again — that
   * list's name settles it.
   */
  heardIn(fileId: string, name: string | null | undefined, conversationId?: string): void {
    if (name == null || this.names.get(fileId)?.seen.has(name)) return;
    if (this.hear(fileId, { name, from: 0, to: this.tick() }, conversationId)) this.renamed(fileId);
  }

  /** `nameFor` by the account alone (its lists and answers). */
  nameOf(fileId: string): string | undefined {
    return this.nameFor(fileId);
  }

  /**
   * Stored (an upload's answer, a zip's entries, a big file's finish) — never one removed or cancelled since. `from`: the
   * number taken as the request that answered started (0: not known).
   */
  saved(files: readonly UploadedFile[], from = 0): void {
    const kept = files.filter((f) => this.stands(f));
    for (const f of kept) {
      const seq = this.tick();
      this.hear(f.id, { name: f.name, from, to: seq }, f.conversationId);
      this.at(f.conversationId).changes.push({ seq, saved: f });
    }
    for (const c of new Set(kept.map((f) => f.conversationId))) this.publish(c);
  }

  /** Removed: no longer there, for good. */
  removed(files: readonly { id: string; conversationId: string }[]): void {
    for (const f of files) this.gone.add(f.id);
    for (const c of new Set(files.map((f) => f.conversationId))) this.publish(c);
  }

  /** An upload cancelled on the server: none of its files is there, for good (its late answer never taken). */
  cancel(uploadId: string): void {
    this.cancelledIds.add(uploadId);
    for (const c of this.held.keys()) this.publish(c);
  }

  isCancelled(uploadId: string): boolean {
    return this.cancelledIds.has(uploadId);
  }

  /** A message took these files (a send's answer, a 🔬 question's): sent. */
  sent(conversationId: string, fileIds: readonly string[], messageId: string): void {
    if (!fileIds.length) return;
    this.at(conversationId).changes.push({ seq: this.tick(), sent: new Set(fileIds), messageId });
    this.publish(conversationId);
  }

  /**
   * The conversation is closed to this account (its read said so, #499): its list goes, and no read started before now
   * is taken in or given to its caller — one started after it (it is open again) is.
   */
  drop(conversationId: string): void {
    this.held.set(conversationId, { seq: this.tick(), list: undefined, changes: [] });
    this.publish(conversationId);
  }

  clear(): void {
    this.held.clear();
    this.gone.clear();
    this.cancelledIds.clear();
    this.names.clear();
    this.where.clear();
    this.rechecks.clear();
    this.generation++;
    this.ver++;
  }

  /**
   * A name the server gave the file (#376 U3 review 6), by the one rule (`hearName`): not sure, its conversation's list
   * is read again. True when what is shown changed.
   */
  private hear(fileId: string, heard: NameHeard, conversationId?: string): boolean {
    if (conversationId !== undefined) this.where.set(fileId, conversationId);
    const was = this.names.get(fileId);
    const { state, recheck } = hearName(was, heard);
    this.names.set(fileId, state);
    if (recheck) this.recheck(conversationId ?? this.where.get(fileId));
    return !was || shownName(state) !== shownName(was);
  }

  /**
   * The conversation's list read again (#376 U3 review 6) — started after the name that made one not sure came, so its
   * names settle (`hearName`). One at a time by conversation; asked again meanwhile, once more after it — asked by
   * the same answer before it starts, the one read. A read that fails settles nothing (its kind until a later list);
   * one whose account closed meanwhile is dropped (`read`).
   */
  private recheck(conversationId: string | undefined): void {
    if (conversationId === undefined) return;
    const on = this.rechecks.get(conversationId);
    if (on) {
      on.again = true;
      return;
    }
    const run = { again: false };
    const generation = this.generation;
    this.rechecks.set(conversationId, run);
    void (async () => {
      try {
        for (;;) {
          // After the answer that asked for it is taken in (its read goes on first); asked again by that same answer
          // (another of its files not sure) — this read is for them all (#376 U3 review 7).
          await Promise.resolve();
          run.again = false;
          if (generation !== this.generation) return;
          await this.read(conversationId).catch(() => undefined);
          if (!run.again || generation !== this.generation) return;
        }
      } finally {
        // Let go in the same step as the last `again` was looked at: one asked for after it starts a read of its own
        // (#376 U3 review 7).
        if (this.rechecks.get(conversationId) === run) this.rechecks.delete(conversationId);
      }
    })();
  }

  /** A file named anew outside a read (a message's name): every list that has it, and everyone, hears of it. */
  private renamed(fileId: string): void {
    let told = false;
    for (const c of this.held.keys())
      if (this.view(c)?.some((f) => f.id === fileId)) {
        this.publish(c);
        told = true;
      }
    if (told) return;
    this.ver++;
    for (const fn of [...this.listeners]) fn();
  }

  private stands(f: UploadedFile): boolean {
    const u = uploadOf(f.uploadId);
    return !this.gone.has(f.id) && (u === undefined || !this.cancelledIds.has(u));
  }

  private at(conversationId: string) {
    let at = this.held.get(conversationId);
    if (!at) this.held.set(conversationId, (at = { seq: 0, list: undefined, changes: [] }));
    return at;
  }

  private publish(conversationId: string): void {
    this.ver++;
    const list = this.view(conversationId);
    if (list) this.d.write?.(conversationId, list);
    for (const fn of [...this.listeners]) fn();
  }
}

/** The account's lists by its query cache (`markFilesSent` reaches them so — #376 U3). */
const byCache = new WeakMap<QueryClient, FileLists>();
export const listsOf = (qc: QueryClient): FileLists | undefined => byCache.get(qc);

/**
 * The new chat's screen state the account holds (#376 U3 I3-1): its target and the conversation it is making, shared
 * by the new-chat screens while either is under way — a screen back meanwhile goes on with the same; let go once both
 * are over and no screen is open, or once its first message is queued.
 */
export type ChatSlot = { screens: number; released: boolean; busy: () => boolean };

export class BigUploads {
  private readonly jobs = new Map<string, Job>();
  private readonly listeners = new Set<() => void>();
  private view: readonly BigEntry[] = [];
  private running = false;
  private closed = false;
  /**
   * The new-chat screen's conversation and its big uploads that are under way or whose file is still unsent there
   * (plan v2 P8): the next new-chat screen goes on with that conversation only while one of them is left — a candidate
   * only; whether it does is its slot's decision (`chatSlot`, #376 U3).
   */
  private newChat: { conversationId: string; uploads: Set<string> } | undefined;
  private wake: (() => void) | undefined;
  private leaving = false;
  private readonly deps: BigDeps;
  /** The conversations' lists (#376 U3 I3-4). */
  readonly lists: FileLists;
  /**
   * Uploads under way by conversation (#376 U3 I3-3) — big ones and the composers' others, zips too — numbered on the
   * account's clock when their conversation is known; out once stored, failed or cancelled.
   */
  private readonly work = new Map<string, { conversationId: string | undefined; seq: number }>();
  private chat: ChatSlot | undefined;

  constructor(
    /** The signed-in account (#308): its requests say so. */
    readonly account: string | undefined,
    deps: Partial<BigDeps> = {},
  ) {
    this.deps = { ...pageDeps(), ...deps };
    const cache = this.deps.cache;
    this.lists = new FileLists({
      read: (c, signal) => this.deps.api.list(c, signal),
      write: cache ? (c, list) => cache.setQueryData(["files", c], list) : undefined,
    });
    if (cache) byCache.set(cache, this.lists);
    this.deps.window?.addEventListener("online", this.onOnline);
    this.deps.window?.addEventListener("offline", this.onOffline);
  }

  /** A file over 50 MB picked, dropped or pasted: it goes when its turn comes. */
  add(o: {
    uploadId: string;
    file: File;
    conversation: (signal?: AbortSignal) => Promise<string>;
    fromNewChat: boolean;
    /**
     * The upload ids of the pick it came with, in the order picked (itself among them; #376 U3 review 3): where it goes
     * known, all of them are under way there at once — before any of them is counted.
     */
    pick?: readonly string[];
  }): void {
    if (this.closed) return;
    const cut = new AbortController();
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
      cut,
      where: o.conversation(cut.signal),
      lastTaken: this.deps.now(),
      stopped: false,
    };
    // Known at once, also while it waits its turn: a new-chat screen opened meanwhile goes on with it (plan v2).
    job.where.then(
      (id) => {
        if (job.stopped || this.closed) return;
        job.conversationId = id;
        this.enlist(job.uploadId, id);
        this.settle(o.pick ?? [], id);
        if (job.fromNewChat) this.track(id, job.uploadId);
        this.changed();
        void this.precount(job, id);
      },
      // Its failure is the run's: said on its chip when its turn comes.
      () => {},
    );
    this.jobs.set(o.uploadId, job);
    this.changed();
    void this.pump();
  }

  /**
   * ✕ on its chip: nothing more of it is sent (the request under way is cut, a wait to send again ends — the next file's
   * turn comes at once, review 4); the composer cancels it on the server.
   */
  cancel(uploadId: string): void {
    this.untrack(uploadId);
    const job = this.jobs.get(uploadId);
    if (!job) return;
    job.stopped = true;
    job.abort?.abort();
    job.cut.abort();
    // Nothing more of it is stored from here (the composer cancels it on the server).
    this.delist(uploadId);
    if (job.state === "sending" || job.state === "finishing") this.wake?.();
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

  /**
   * An upload whose conversation is known — from the pick, when it is (#376 U3 ⑬): under way there until stored,
   * failed or cancelled, in the order picked (another conversation after all — its own made anew — keeps its turn).
   * Its conversation not known yet (`undefined`: a new chat's still to be decided, a list not read yet): its turn is
   * taken at the pick all the same — every file of a pick in the order picked, big or not (#376 U3 review 2) — and it
   * is counted once its conversation is known.
   */
  enlist(uploadId: string, conversationId: string | undefined): void {
    if (this.closed) return;
    const w = this.work.get(uploadId);
    if (w) w.conversationId = conversationId ?? w.conversationId;
    else this.work.set(uploadId, { conversationId, seq: this.lists.tick() });
  }

  /**
   * A pick's conversation decided (#376 U3 review 3): each of its uploads still under way and still waiting for it is
   * under way there from now, in the order picked — the whole pick at once, whichever of it hears first, so none is
   * counted without the ones picked before it. One taken out meanwhile (delisted) stays out.
   */
  settle(uploadIds: readonly string[], conversationId: string): void {
    for (const u of uploadIds) {
      const w = this.work.get(u);
      if (w && w.conversationId === undefined) w.conversationId = conversationId;
    }
  }

  /** Its turn among what is under way (undefined: not under way in a known conversation). */
  order(uploadId: string): number | undefined {
    return this.work.get(uploadId)?.seq;
  }

  delist(uploadId: string): void {
    this.work.delete(uploadId);
  }

  /** The uploads under way in the conversation — those before `me` only (none given: all of them). */
  underWay(conversationId: string, me?: string): Set<string> {
    const mine = me === undefined ? undefined : this.work.get(me)?.seq;
    return new Set(
      [...this.work].flatMap(([u, w]) =>
        w.conversationId === conversationId && u !== me && (mine === undefined || w.seq < mine) ? [u] : [],
      ),
    );
  }

  /** The new chat's slot (#376 U3): the one held — or a new one when none is. */
  chatSlot<T extends ChatSlot>(make: () => T): T {
    if (!this.chat || this.closed) this.chat = make();
    return this.chat as T;
  }

  /** A new-chat screen with this slot is there (again). */
  openChat(s: ChatSlot): void {
    s.screens++;
    if (!this.chat && !s.released && !this.closed) this.chat = s;
  }

  /** …gone. */
  closeChat(s: ChatSlot): void {
    s.screens--;
    this.settleChat(s);
  }

  /** Its decision or its conversation's making over: let go once no screen is open either. */
  settleChat(s: ChatSlot): void {
    if (this.chat === s && s.screens <= 0 && !s.busy()) this.chat = undefined;
  }

  /** Its first message queued: the next new chat starts afresh. */
  releaseChat(s: ChatSlot): void {
    s.released = true;
    if (this.chat === s) this.chat = undefined;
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
    this.chat = undefined;
    for (const job of this.jobs.values()) {
      job.stopped = true;
      job.abort?.abort();
      job.cut.abort();
    }
    this.jobs.clear();
    this.work.clear();
    this.lists.clear();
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
      // Where it goes — ✕ ends this wait at once too (#376 U3 I3-2): the next file's turn comes.
      const id = await Promise.race([
        job.where,
        new Promise<never>((_, reject) =>
          job.cut.signal.addEventListener("abort", () => reject(new Stopped()), { once: true }),
        ),
      ]);
      if (job.stopped) return;
      // Its hour starts with its turn: waiting behind another file is no break.
      job.lastTaken = this.deps.now();
      // Room for it in its conversation, read right before its start (#376 review 3 — it may have waited its turn
      // while the places filled): the places rule (U3 I3-3) on the newest list, with the uploads there under way
      // before it — never itself, never one whose file is in the list already. None: it fails as the slot check says,
      // and nothing of it is sent. Cut like every request of it (its deadline, offline, ✕: review 4).
      const listed = await this.again(job, (signal) => this.lists.read(id, signal), timing.callMs);
      const taken = placesTaken({ list: listed, underWay: this.underWay(id, job.uploadId) });
      if (taken >= FILE_LIMITS.perConversation) throw new ApiError(409, "too_many_files");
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
      // After the last piece a break sends the finish again (spec v2 보충 ⑤): it answers with the file either way —
      // named as the server names it while the answering request is under way (its start numbered: #376 U3 review 5).
      let from = 0;
      const file = await this.again(
        job,
        (signal) => {
          from = this.lists.tick();
          return api.finishBig(id, job.uploadId, this.account, signal);
        },
        timing.callMs,
        true,
      );
      job.state = "done";
      job.file = file;
      job.received = job.bytes;
      // Stored (the first answer, or the same file again after a lost one — U2): once in its list.
      this.delist(job.uploadId);
      this.lists.saved([file], from);
      this.changed();
    } catch (e) {
      if (job.stopped || this.closed || e instanceof Stopped) return;
      job.state = "failed";
      job.waiting = false;
      job.error = this.failure(job, e);
      this.delist(job.uploadId);
      // Nothing of it was stored: no reason for a new chat to go on with its conversation.
      this.newChat?.uploads.delete(job.uploadId);
      this.changed();
    } finally {
      job.abort = undefined;
    }
  }

  /**
   * A file waiting its turn (#376 review 4 — the account holds it from the pick): its places counted as soon as its
   * conversation is known — the places rule (U3 I3-3) on the newest list, with the uploads there under way before it
   * (big or not, from any composer) — none left, it fails at once with the places' words, nothing of it sent (as a file
   * picked on a list that is read). Counted again right before its start (`run`). A read that fails decides nothing.
   */
  private async precount(job: Job, id: string): Promise<void> {
    if (job.state !== "queued") return;
    const listed = await this.lists.read(id).catch(() => undefined);
    if (!listed || job.stopped || this.closed || job.state !== "queued") return;
    const taken = placesTaken({ list: listed, underWay: this.underWay(id, job.uploadId) });
    if (taken < FILE_LIMITS.perConversation) return;
    job.state = "failed";
    this.delist(job.uploadId);
    job.error = errorText(new ApiError(409, "too_many_files"));
    this.newChat?.uploads.delete(job.uploadId);
    this.changed();
  }

  private took(job: Job, received: number): void {
    job.received = received;
    job.lastTaken = this.deps.now();
    if (job.waiting) job.waiting = false;
    this.changed();
  }

  /**
   * One request, sent again after every break until it is answered (or the upload stops, or its keep time is over).
   * Cut (its deadline, offline, ✕), it is over at once — whether the request itself stops or not (review 4).
   * `once`: sent one more time after its time — a finish, whose file may be stored already (its answer lost) and has no
   * time of its own; if not, the server refuses it as expired.
   */
  private async again<T>(
    job: Job,
    call: (signal: AbortSignal) => Promise<T>,
    deadline: number,
    once = false,
  ): Promise<T> {
    const { now, timing } = this.deps;
    for (;;) {
      if (job.stopped || this.closed) throw new Stopped();
      // Past the time the server can have it (Q3 A). Once started, an hour without an answer does not say so: the
      // server may have taken the piece whose answer was lost, and is asked. Here, so that every way to a request — the
      // wait's end, `online` — passes it.
      if (now() - job.lastTaken > (job.boot === undefined ? timing.keepMs : timing.doubtMs)) {
        if (!once) throw new ApiError(410, "upload_expired");
        once = false;
      }
      const ctl = new AbortController();
      job.abort = ctl;
      const timer = setTimeout(() => ctl.abort(), deadline);
      const cut = new Promise<never>((_, reject) =>
        ctl.signal.addEventListener("abort", () => reject(new DOMException("cut", "AbortError")), {
          once: true,
        }),
      );
      try {
        const r = await Promise.race([call(ctl.signal), cut]);
        if (job.waiting) {
          job.waiting = false;
          this.changed();
        }
        return r;
      } catch (e) {
        if (job.stopped || this.closed) throw new Stopped();
        // A refusal whose body was lost: the server answers the same request the same way (or as things are by then),
        // nothing done twice.
        if (!(e instanceof ApiError && e.unread) && !isBreak(e)) throw e;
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

/** The signed-in account's big uploads (`AccountData`); none outside it (tests of single screens). */
export const BigUploadsContext = createContext<BigUploads | null>(null);
export const useBigUploads = (): BigUploads | null => useContext(BigUploadsContext);
