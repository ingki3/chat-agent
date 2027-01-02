import { createContext, useContext } from "react";
import {
  sendTagOfKey,
  type Message,
  type ResearchKind,
  type Run,
  type StartRunResponse,
} from "@agentlee/shared";
import { ApiError, errorCode, errorText } from "../api.js";
import type { Attachment } from "./Attachments.js";
import { kindName } from "./big-upload.js";

/**
 * Messages on their way (#308): Enter empties the composer at once and the message shows in the thread as "보내는 중"
 * until the server has it. Each send is one entry with one Idempotency-Key — its id here too, and the key every
 * "다시 보내기" sends again, so the server writes it once however often it is asked (runtime/runs.ts `begin`).
 *
 * The store belongs to the signed-in account (App.tsx `AccountData`): the raw text typed is kept in this tab's memory
 * only, until the server's answer (then only the server's message and the ids are kept), and dropped with the account
 * (`close`). An entry ends when the server's message is in the conversation's list — found by its id from the send's
 * answer, or by its `sendTag` when a list read comes before that answer.
 *
 * - `sending`: the request is on its way (or its answer came: `confirmed` holds the server's message, shown instead of
 *   the raw text until the list has it).
 * - `unknown`: no answer that says whether it was written (network, a proxy's page, an answer this page cannot read) —
 *   "전송 여부를 확인하지 못했어요" with "다시 보내기" (same key, conversation, text and files). Never sent again by itself,
 *   and never given back to the composer: the first request may still arrive, so only the same key may go again.
 * - `refused`: the first request was answered that nothing was written (or it failed before the message request): the
 *   composer takes the text and files back.
 * - `held`: decided before the page knew whose conversation it is — nothing sent, nothing shown in the thread; sent once
 *   the owner is known (a deleted conversation: back on the new-chat screen, like any refused one).
 */
export type SendState = "sending" | "unknown" | "refused" | "held";

export type Outgoing = {
  /** The send's Idempotency-Key (also its id here). */
  key: string;
  /** The conversation it goes to; null while the new chat's conversation is being made. */
  target: string | null;
  /**
   * The new-chat screen it was written on (one id per screen instance) while that screen makes its conversation; null
   * once it belongs to a conversation (`attach`), and for a conversation's own composer.
   */
  draft: string | null;
  /**
   * The composer it was sent from (one id per composer instance): only that composer, still mounted, takes a refusal
   * back by itself. Anything else unsettled goes to the account's tray (`trayOf`) — no other screen takes it.
   */
  composer: string | null;
  /**
   * Put back into this composer (its own refusal, or the tray's 입력창으로): kept here all the same — until that
   * composer sends again (`resent`), the user throws it away, or the server accepts it. The composer gone, it shows in
   * the tray again (#308 RY6).
   */
  restoredTo: string | null;
  /** What is sent (trimmed); emptied once the server has answered. */
  text: string;
  /** As typed: what the composer gets back on a refusal; emptied once the server has answered. */
  input: string;
  /** Sent with the notice of what making speech means above it (#478 C7): it comes back with the text (#514). */
  speech?: boolean;
  fileIds: readonly string[];
  /** The composer chips of `fileIds` (done uploads, with the server's file names), in that order. */
  attachments: readonly Attachment[];
  /** `sendTagOfKey(key)` once computed (the request waits for it). */
  tag: string | null;
  state: SendState;
  /**
   * It was `unknown` once (it may be stored): uncertain for life — until the server is seen to have it (then it goes).
   * Only the same key goes again, to its own conversation, whatever a later request is answered (a 503 too); it is
   * never put into a composer (#308 r11): 다시 보내기, 복사 or 버리기 only.
   */
  uncertain: boolean;
  /**
   * Taken by a 깊이 조사 question (put back into a composer, then asked as research): `pending` until that request
   * ends — put into no composer meanwhile; asked: it goes; refused: back as it was; no answer: `unknown` (it may be
   * that question now — copied or thrown away only).
   */
  research: "pending" | "unknown" | null;
  /** …asked as a 토론 (#665) instead. */
  asked?: ResearchKind;
  /**
   * Its conversation is gone (deleted: its read or this send answered 404). Taken care of on the new-chat screen —
   * a refused one comes back there, an unknown one can be sent again from there (404 then gives it back).
   */
  gone: boolean;
  error: string | null;
  /** The refusal's code (`invalid_attachment` restores only the files still unsent). */
  code: string | null;
  /** The server's message from the send's answer (its text as stored: secrets masked). */
  confirmed: Message | null;
  at: number;
};

/** Entries kept at most: past it a new send is refused before the composer is emptied (nothing is silently dropped). */
export const OUTBOX_LIMIT = 20;
export const OFFLINE_TEXT = "오프라인이에요. 연결되면 다시 보내 주세요.";

/** A failure before the message request was made (the new chat's chip choice, conversation or settings; the tag). */
export class PreSendError extends Error {
  constructor(readonly reason: unknown) {
    super("pre_send");
    this.name = "PreSendError";
  }
}

/** Why a failure carries what it does: the inner error of a `PreSendError`. */
export const failureOf = (e: unknown) => (e instanceof PreSendError ? e.reason : e);

/**
 * A first attempt's failure. Its key is new, so the server's refusal (a JSON 4xx, or 503 `shutting_down`) means nothing
 * was written (refusals roll back, conversations/routes.ts); so does a failure before the request. Anything else may
 * have been written: no answer at all, a proxy's page (code `unknown`), another 5xx, an answer that could not be read.
 * A later attempt of an `unknown` send is never `refused`: its first request may still reach the server.
 */
/** The server's own word that the conversation is deleted: HTTP 404 with its code `not_found` (never a proxy's 404). */
export const isGone = (e: unknown): boolean =>
  e instanceof ApiError && e.status === 404 && e.code === "not_found";

export function firstOutcome(e: unknown): "refused" | "unknown" {
  if (e instanceof PreSendError) return "refused";
  if (!(e instanceof ApiError) || e.code === "unknown") return "unknown";
  if (e.status >= 400 && e.status < 500) return "refused";
  return e.status === 503 && e.code === "shutting_down" ? "refused" : "unknown";
}

/**
 * The chips of the files sent, in their order — with no name of their own (#376 U3 review 4): wherever they are drawn
 * (the message on its way, a composer they come back to), each file is named by its id as the account names it then;
 * the chip keeps only its kind, never the name it was picked or stored with.
 */
export function sentChips(items: readonly Attachment[], fileIds: readonly string[]): Attachment[] {
  return fileIds.flatMap((f) =>
    items
      .filter((x) => x.file?.id === f)
      .slice(0, 1)
      .map((x) => ({ ...x, name: kindName(x.file!.kind) })),
  );
}

type NewEntry = Pick<Outgoing, "key" | "target" | "draft" | "text" | "input" | "fileIds" | "attachments"> &
  Partial<Pick<Outgoing, "composer" | "speech">>;

/** A mounted composer, as the tray sees it: whether it is empty, and how it takes an entry back. */
export type ComposerSlot = {
  /** The conversation it uploads to (its files fit there); null for the new chat. */
  target: string | null;
  empty: boolean;
  /**
   * It can send where it is (a conversation known to be this account's, or the new chat): only then does it offer its
   * own refusals beside it — otherwise they are in the tray (r12).
   */
  writable: boolean;
  /** Puts the entry's text (and its files, when they fit) into the composer; false when it cannot now. */
  take: (e: Outgoing) => Promise<boolean>;
  /**
   * Sends these words as its own, now (#668) — true once the outbox has them; kept out, it says why beside it. Null
   * while something is in the composer, or it is spoken into.
   */
  say?: ((text: string) => boolean) | null;
};

/** Whether the list already shows this entry's message. */
export function listed(e: Outgoing, rows: readonly Message[]): boolean {
  return rows.some(
    (m) =>
      m.role === "user" && ((!!e.confirmed && m.id === e.confirmed.id) || (!!e.tag && m.sendTag === e.tag)),
  );
}

/**
 * Whether the list was read after the answered message was replaced (an edit in another tab, of it or of an earlier
 * message): a row that replaces it, or one of a later revision while it is not there. Not shown again then.
 * Nor once every row is newer than it: it is on an older page (#645). A list read before the send ends before it.
 */
export function replaced(e: Outgoing, rows: readonly Message[]): boolean {
  // Its send written, then edited (it may be in no answer at all: lost) — the server says so by its tag.
  if (e.tag && rows.some((r) => r.replacedSendTags?.includes(e.tag!))) return true;
  const m = e.confirmed;
  if (!m || rows.some((r) => r.id === m.id)) return false;
  if (rows.length && rows.every((r) => r.seq > m.seq)) return true;
  return rows.some((r) => r.replaces === m.id || r.revision > m.revision);
}

/** The list row that shows this entry's message, if any. */
export const rowOf = (e: Outgoing, rows: readonly Message[]): Message | undefined =>
  rows.find(
    (m) =>
      m.role === "user" && ((!!e.confirmed && m.id === e.confirmed.id) || (!!e.tag && m.sendTag === e.tag)),
  );

export class Outbox {
  #items: readonly Outgoing[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #tags = new Map<string, Promise<string>>();
  /** Keys whose request is on its way: one request per key at a time (Enter, "다시 보내기", the #141 queue). */
  readonly #posting = new Set<string>();
  /** Per conversation, the run a send of this tab started last (`active-run` answers from before it are not taken). */
  readonly #started = new Map<string, { runId: string; at: number }>();
  /** Runs whose end this tab has seen: a late send answer never follows one again. */
  readonly ended = new Set<string>();
  /** The run a send started, by the send's key, once its answer named it (#758). */
  readonly runOf = new Map<string, string>();
  #closed = false;
  readonly #now: () => number;
  readonly #signedIn: () => boolean;

  /**
   * `account`: the user id it belongs to — every write of its sends says so (the server refuses another one's).
   * `signedIn`: whether the page's sign-in read says this account now, and is not being checked again.
   */
  constructor(
    readonly account?: string,
    now: () => number = Date.now,
    signedIn: () => boolean = () => true,
  ) {
    this.#now = now;
    this.#signedIn = signedIn;
  }

  /** Conversations known deleted (its menu here, or a read that answered 404 `not_found`). */
  #deleted = new Set<string>();
  isDeleted(conversationId: string): boolean {
    return this.#deleted.has(conversationId);
  }

  subscribe = (fn: () => void) => {
    this.#listeners.add(fn);
    return () => void this.#listeners.delete(fn);
  };
  /** The entries, oldest first (a new array on every change: `useSyncExternalStore`). */
  snapshot = (): readonly Outgoing[] => this.#items;
  /** Signed out or another account: nothing more is started for its sends. */
  get closed() {
    return this.#closed;
  }

  #set(items: readonly Outgoing[]) {
    this.#items = items;
    for (const fn of [...this.#listeners]) fn();
  }

  get(key: string): Outgoing | undefined {
    return this.#items.find((e) => e.key === key);
  }

  /** False when it cannot be kept (closed, or full): the composer keeps its text then. `held`: not to be sent yet. */
  /**
   * `replaces`: messages put back into the composer this one is sent from — they go with it, in the same step (the cap
   * is counted without them).
   */
  add(e: NewEntry, held = false, replaces: readonly string[] = []): boolean {
    const rest = this.#items.filter((x) => !replaces.includes(x.key));
    // Accepted ones (waiting only to be replaced by the list) do not count: the cap is for messages not settled.
    if (this.#closed || rest.filter((x) => !x.confirmed).length >= OUTBOX_LIMIT) return false;
    for (const k of replaces) this.#tags.delete(k);
    this.#set([
      ...rest,
      {
        composer: null,
        ...e,
        restoredTo: null,
        research: null,
        tag: null,
        state: held ? "held" : "sending",
        uncertain: false,
        gone: false,
        error: null,
        code: null,
        confirmed: null,
        at: this.#now(),
      },
    ]);
    const tag = sendTagOfKey(e.key);
    this.#tags.set(e.key, tag);
    tag.then(
      (t) => this.patch(e.key, { tag: t }),
      () => undefined,
    );
    return true;
  }

  /** The send tag, once computed: a request is made only then (a list read before its answer finds it). */
  tagOf(key: string): Promise<string> {
    return this.#tags.get(key) ?? Promise.reject(new Error("no tag"));
  }

  patch(key: string, p: Partial<Omit<Outgoing, "key">>) {
    if (!this.get(key)) return;
    this.#set(this.#items.map((e) => (e.key === key ? { ...e, ...p } : e)));
  }

  remove(key: string) {
    if (!this.get(key)) return;
    this.#tags.delete(key);
    this.#set(this.#items.filter((e) => e.key !== key));
  }

  /** One request per key at a time: false when one is already on its way. */
  claim(key: string): boolean {
    if (this.#posting.has(key)) return false;
    this.#posting.add(key);
    return true;
  }

  release(key: string) {
    this.#posting.delete(key);
  }

  /**
   * The send's answer came: the server's message shows from now on. The raw text and the local chips go — only what
   * matches it with the list is kept (the ids, the tag).
   */
  confirm(key: string, m: Message) {
    // Its conversation found deleted already: accepted, and gone with it — nothing to show.
    if (this.get(key)?.gone) return this.remove(key);
    this.patch(key, {
      confirmed: m,
      text: "",
      input: "",
      attachments: [],
      state: "sending",
      error: null,
      code: null,
    });
  }

  /** `gone`: the failure itself proved the conversation deleted (`isGone` — the server's 404 `not_found`). */
  fail(key: string, state: "unknown" | "refused", error: string, code: string | null, gone = false) {
    const e = this.get(key);
    if (!e) return;
    this.patch(key, {
      // Once possibly stored, never a plain refusal (nothing but its conversation gone settles that).
      state: e.uncertain && !gone ? "unknown" : state,
      error,
      code,
      uncertain: e.uncertain || state === "unknown",
      gone: e.gone || gone,
    });
  }

  /**
   * The conversation was found deleted (its read answered the server's 404 `not_found`, or this tab deleted it): its
   * entries go to the new-chat screen — but one the server had already accepted is simply done (it went with it).
   */
  targetGone(conversationId: string) {
    // Known deleted from now on, whether or not anything here goes to it: a new chat that made it (a file's upload)
    // makes another one for its next send (r14).
    this.#deleted.add(conversationId);
    const hit = this.#items.filter((e) => e.target === conversationId);
    if (!hit.length) return;
    for (const e of hit) if (e.confirmed) this.#tags.delete(e.key);
    this.#set(
      this.#items.flatMap((e) =>
        e.target !== conversationId
          ? [e]
          : e.confirmed
            ? []
            : // A held one was never sent: simply given back (to the tray).
              [
                {
                  ...e,
                  gone: true,
                  ...(e.state === "held" ? { state: "refused" as const, error: null, composer: null } : {}),
                },
              ],
      ),
    );
  }

  /**
   * The account's sign-in is being checked again (its answer failed): the screens are locked and no new send is
   * decided — but nothing is dropped; the same account confirmed again carries on, another account or a sign-out
   * closes this store.
   */
  #locked = false;
  /** A write of this account was refused for another session's (`account_mismatch`): locked until the account is
   * known again (`setLocked(false)` after a fresh sign-in read, or this store closed with the account). */
  #mismatch = false;
  #unlocked: (() => void)[] = [];
  get locked() {
    return this.#locked || this.#mismatch;
  }
  /**
   * This browser's sign-in is known to be this account's (#301, C9) — asked each time, never kept: `closed` and
   * `locked` say nothing yet while the sign-in is read again after another tab's change.
   */
  get sure() {
    return !this.#closed && !this.locked && this.#signedIn();
  }
  #mismatchGen = 0;
  /** A 409 `account_mismatch`: locked, and a new generation — only a sign-in read started after it may unlock. */
  mismatch(): number {
    this.#mismatchGen++;
    if (!this.#mismatch) {
      this.#mismatch = true;
      this.#set([...this.#items]);
    }
    return this.#mismatchGen;
  }
  get mismatchGen() {
    return this.#mismatchGen;
  }
  /**
   * A sign-in read started at generation `gen` (after that 409) found this same account: unlocked — unless another
   * 409 came meanwhile.
   */
  clearMismatch(gen: number) {
    if (!this.#mismatch || gen !== this.#mismatchGen) return;
    this.#mismatch = false;
    if (!this.locked) for (const fn of this.#unlocked.splice(0)) fn();
    this.#set([...this.#items]);
  }
  get mismatched() {
    return this.#mismatch;
  }
  /** The sign-in being checked again (its read failing): `true`; known again: `false` (a mismatch stays locked until
   * `clearMismatch`). */
  setLocked(locked: boolean) {
    const was = this.locked;
    this.#locked = locked;
    if (!this.locked) for (const fn of this.#unlocked.splice(0)) fn();
    if (was !== this.locked) this.#set([...this.#items]); // screens read `locked` again
  }
  /**
   * Before every write of a send (making the conversation, its settings, the message): waits while the sign-in is
   * being checked again — the same account confirmed goes on; signed out or another account: false (nothing is
   * written; the store is closed).
   */
  async ready(): Promise<boolean> {
    while (this.locked && !this.#closed) await new Promise<void>((r) => this.#unlocked.push(r));
    return !this.#closed;
  }

  /** The conversation's list as read: entries it shows (by message id or send tag) or replaced are done — returned. */
  settleListed(target: string, rows: readonly Message[]): Outgoing[] {
    const done = this.#items.filter((e) => e.target === target && (listed(e, rows) || replaced(e, rows)));
    if (done.length) {
      for (const e of done) this.#tags.delete(e.key);
      this.#set(this.#items.filter((e) => !done.includes(e)));
    }
    return done;
  }

  /**
   * A list read after the send's answer did not show its message: another tab replaced it (an edit) — the answer's
   * message is not shown again.
   */
  dropConfirmed(key: string) {
    if (this.get(key)?.confirmed) this.remove(key);
  }

  /** Files that belong to a message on its way: never offered again as unsent chips (`restoreChips`). */
  heldFiles(): ReadonlySet<string> {
    return new Set(this.#items.flatMap((e) => e.fileIds));
  }

  readonly #composers = new Map<string, ComposerSlot>();
  readonly #views = new Map<string, number>();

  /** Put back into composer `id`: kept until that composer sends again (or it is thrown away / accepted). */
  markRestored(key: string, id: string) {
    const e = this.get(key);
    if (!e) return;
    // A held one is no longer sent by itself (its owner known): it is in that composer now — the user sends it.
    this.patch(key, e.state === "held" ? { restoredTo: id, state: "refused" } : { restoredTo: id });
  }

  /**
   * Composer `id` sent what it holds now: the messages put back into it went with it (edited or not) — done here.
   * `keys`: only those (a 깊이 조사 question that took exactly them).
   */
  resent(id: string, keys?: readonly string[]) {
    const gone = this.#items.filter((e) =>
      keys ? keys.includes(e.key) && (e.restoredTo === id || e.restoredTo === null) : e.restoredTo === id,
    );
    if (!gone.length) return;
    for (const e of gone) this.#tags.delete(e.key);
    this.#set(this.#items.filter((e) => !gone.includes(e)));
  }

  /**
   * Composer `id` emptied by the user (not by a send): what was put back into it is no longer there — shown in the
   * tray again (never auto-restored a second time), so a later send of something else does not take it along.
   */
  unrestore(id: string) {
    const back = this.#items.filter((e) => e.restoredTo === id);
    if (!back.length) return;
    this.#set(
      this.#items.map((e) =>
        e.restoredTo === id ? { ...e, restoredTo: null, composer: e.composer === id ? null : e.composer } : e,
      ),
    );
  }

  /** A 깊이 조사 question took these (put back into its composer) and is on its way; `end`: how it went. */
  researching(keys: readonly string[], asked: ResearchKind = "research") {
    for (const k of keys) if (this.get(k)) this.patch(k, { research: "pending", asked });
  }
  researched(keys: readonly string[], how: "refused" | "unknown") {
    for (const k of keys)
      if (this.get(k)?.research === "pending")
        this.patch(
          k,
          how === "refused" ? { research: null } : { research: "unknown", restoredTo: null, composer: null },
        );
  }

  /** The messages put back into composer `id` (still kept). */
  restoredIn(id: string): string[] {
    return this.#items.flatMap((e) => (e.restoredTo === id ? [e.key] : []));
  }

  /** A composer is mounted (or tells it has changed): the tray may offer it what it holds. */
  setComposer(id: string, slot: ComposerSlot | null) {
    if (slot) this.#composers.set(id, slot);
    else this.#composers.delete(id);
    this.#set([...this.#items]);
  }

  composerSlot(id: string | null): ComposerSlot | undefined {
    return id ? this.#composers.get(id) : undefined;
  }

  /** The composer on screen that sends to this conversation. */
  composerOf(target: string): ComposerSlot | undefined {
    return [...this.#composers.values()].find((c) => c.target === target);
  }

  hasComposer(id: string | null): boolean {
    return !!id && this.#composers.has(id);
  }

  /** Composer `id` is on screen and can send where it is: it offers its own refusals itself. */
  offers(id: string | null): boolean {
    return !!this.composerSlot(id)?.writable;
  }

  /**
   * The conversation turned out not this account's to write (a shared reader): its refusals without a reason say so —
   * a held one cancelled before it was known, too (r12).
   */
  markForbidden(target: string, error: string) {
    const hit = this.#items.filter(
      (e) =>
        e.target === target && !e.confirmed && e.state === "refused" && e.code !== "forbidden" && !e.error,
    );
    if (!hit.length) return;
    this.#set(this.#items.map((e) => (hit.includes(e) ? { ...e, error, code: "forbidden" } : e)));
  }

  /** The composer on screen that can take a message back now: mounted and empty (the latest one). */
  usableComposer(): ComposerSlot | undefined {
    return [...this.#composers.values()].reverse().find((c) => c.empty);
  }

  /** A conversation's thread is on screen (its unknown messages show there, with 다시 보내기). */
  view(target: string, on: boolean) {
    const n = (this.#views.get(target) ?? 0) + (on ? 1 : -1);
    if (n > 0) this.#views.set(target, n);
    else this.#views.delete(target);
    this.#set([...this.#items]);
  }

  viewing(target: string | null): boolean {
    return !!target && this.#views.has(target);
  }

  /**
   * Held messages of a conversation that turned out not to be writable (a shared reader's, 403): never sent — given
   * back to the tray with the reason.
   */
  refuseHeld(target: string, error: string, code: string) {
    if (!this.#items.some((e) => e.target === target && e.state === "held")) return;
    this.#set(
      this.#items.map((e) =>
        e.target === target && e.state === "held"
          ? { ...e, state: "refused" as const, error, code, composer: null }
          : e,
      ),
    );
  }

  /** The new chat's first message has its conversation: it belongs to it from now on (shown and sent there). */
  attach(key: string, target: string) {
    if (!this.#closed) this.patch(key, { target, draft: null });
  }

  markStarted(conversationId: string, runId: string, at = this.#now()) {
    this.#started.set(conversationId, { runId, at });
  }

  startedIn(conversationId: string) {
    return this.#started.get(conversationId) ?? null;
  }

  /** In use again (React's development double effect closes and opens it once on mount). */
  open() {
    this.#closed = false;
  }

  close() {
    this.#closed = true;
    for (const fn of this.#unlocked.splice(0)) fn();
    this.#started.clear();
    this.ended.clear();
    this.runOf.clear();
    this.#tags.clear();
    this.#posting.clear();
    this.#deleted.clear();
    this.#set([]);
  }
}

/**
 * The account's tray (#308 RY6): messages sent that nothing on screen takes care of — refused ones whose composer is
 * gone (or whose conversation is), held ones refused (404, 403, a shared reader's), unknown ones of a deleted
 * conversation or of one not on screen. They leave it only when taken back into a composer, thrown away, or accepted.
 */
/**
 * Whether a message may be put into a composer (#308 r11): only one surely not stored — refused (never uncertain), or
 * held (never sent) — and not taken by a 깊이 조사 question. Anything possibly stored is sent again with its own key,
 * copied or thrown away: never a second message.
 */
export const restorable = (e: Outgoing | undefined): e is Outgoing =>
  !!e && !e.uncertain && !e.research && !e.confirmed && (e.state === "refused" || e.state === "held");

export function trayOf(o: Outbox, items: readonly Outgoing[]): Outgoing[] {
  const offered = new Set<string>();
  return items.filter((e) => {
    if (e.confirmed) return false;
    // Put back into a composer still on screen: shown folded ("입력창에 있음"); that composer gone, shown again.
    if (e.restoredTo) return true;
    // Its conversation deleted: here, whatever it was doing (never a bubble — r12/r13).
    if (e.gone) return true;
    // Refused: its own composer (still there) offers one at a time — the first; any other is here.
    if (e.state === "refused") {
      if (e.gone || !restorable(e) || !o.offers(e.composer)) return true;
      if (offered.has(e.composer!)) return true;
      offered.add(e.composer!);
      return false;
    }
    if (e.state === "unknown") return e.gone || !o.viewing(e.target);
    // On its way or waiting for its owner, with nothing on screen showing it: here, with that status.
    return !o.hasComposer(e.composer) && !o.viewing(e.target);
  });
}

/** What a thread shows after its list: entries of `mine` not in the list yet (a refused one is the composer's). */
export function pendingOf(
  items: readonly Outgoing[],
  mine: (e: Outgoing) => boolean,
  rows: readonly Message[] | undefined,
): Outgoing[] {
  return items.filter(
    (e) =>
      mine(e) &&
      // Its conversation deleted: the tray has it (복사·버리기) — never a bubble offering 다시 보내기 (r12).
      !e.gone &&
      e.state !== "refused" &&
      e.state !== "held" &&
      !(rows && (listed(e, rows) || replaced(e, rows))),
  );
}

/**
 * Whether a send's answer may make its run the one followed. Not a run already over (a "다시 보내기" answered with a
 * send written earlier), not one whose end this page has already seen (`ended`), not the run already followed (read
 * before the answer came: never set back to an older state), and never over a newer run in progress — the run is read
 * again instead.
 */
export function followsAnswer(
  cur: Run | null | undefined,
  run: Run,
  ended: ReadonlySet<string> = new Set(),
): boolean {
  if (run.endedAt !== null || ended.has(run.id) || cur?.id === run.id) return false;
  return !(cur && cur.endedAt === null && cur.createdAt > run.createdAt);
}

/** The send's answer as it must be: with the user message it wrote (`StartRunResponse.message` is nullable). */
export type SendResult = StartRunResponse & { message: Message };

const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;

/** What a send's later steps get: only what finds it again — never its text or its chips. */
export type SendRef = { key: string; target: string; fileIds: readonly string[] };

/** The entry as its later steps see it (nothing of its text is kept past this). */
function refOf(o: Outbox, key: string): SendRef | null {
  const e = o.get(key);
  return e?.target ? { key, target: e.target, fileIds: [...e.fileIds] } : null;
}

/** Known to be offline: a send never made goes back to the composer; an `unknown` one keeps its key. */
function heldOffline(o: Outbox, key: string): SendState | "gone" {
  const e = o.get(key);
  if (!e) return "gone";
  if (e.uncertain) o.patch(key, { state: "unknown", error: OFFLINE_TEXT });
  else o.fail(key, "refused", OFFLINE_TEXT, "offline");
  return o.get(key)?.state ?? "gone";
}

/**
 * Sends one entry of a conversation — its first request, or "다시 보내기" once it is `unknown` — and records how it
 * went. One request per key at a time; none while known to be offline (checked again right before the request); none
 * before its send tag is ready. `follow` picks the run to follow from the answer (before the message counts as
 * accepted: the composer is free from then on); `accepted` reads what the answer changed. Both get only a `SendRef`.
 * Nothing follows once the account is gone. Never throws.
 */
export async function dispatchSend(
  o: Outbox,
  key: string,
  steps: {
    post: (e: Outgoing) => Promise<SendResult>;
    follow?: (r: SendResult, ref: SendRef) => unknown;
    accepted: (r: SendResult, ref: SendRef) => unknown;
    unknown?: (ref: SendRef) => void;
  },
): Promise<"sent" | SendState | "gone" | "busy"> {
  const ref = refOf(o, key);
  if (!ref || o.closed) return "gone";
  // Refused (a held one taken over included) and put back into a composer: the user sends it from there — a late
  // owner check sends nothing. (An unknown one may still go with its own key: the server answers that key once.)
  const cur = o.get(key);
  if (cur?.restoredTo && cur.state === "refused") return "busy";
  if (!o.claim(key)) return "busy";
  try {
    // Its conversation found deleted: nothing more goes (the tray has it) — r12. Not sent yet (no request of it can be
    // on its way: this key is claimed here): refused, so it can be put back into a composer; possibly stored once
    // (uncertain): it stays so — 복사·버리기 only (r13).
    const at = o.get(key);
    if (at?.gone) {
      if (at.state === "sending" || at.state === "held") o.patch(key, { state: "refused" });
      return "gone";
    }
    if (offline()) return heldOffline(o, key);
    o.patch(key, { state: "sending", error: null, code: null });
    let r: SendResult;
    try {
      await o.tagOf(key).catch((err: unknown) => {
        throw new PreSendError(err);
      });
      if (!(await o.ready())) return "gone";
      if (offline()) return heldOffline(o, key);
      const now = o.get(key);
      if (!now) return "gone";
      if (now.gone) {
        o.patch(key, { state: "refused" });
        return "gone";
      }
      r = await steps.post(now);
    } catch (err) {
      const cur = o.get(key);
      // Shown by a list read meanwhile (written after all), or the account is gone: nothing to say.
      if (!cur || cur.confirmed || o.closed) return "gone";
      // Once unknown, only a missing conversation settles it as refused: whatever the first request did went with it.
      const gone = isGone(failureOf(err));
      const state = cur.uncertain && !gone ? "unknown" : firstOutcome(err);
      o.fail(key, state, errorText(failureOf(err)), errorCode(failureOf(err)), gone);
      if (state === "unknown") steps.unknown?.(ref);
      return state;
    }
    if (o.closed) return "gone";
    try {
      await steps.follow?.(r, ref);
    } catch {
      // The run is read again by the screen: the message is written all the same.
    }
    if (o.closed) return "gone";
    o.confirm(key, r.message);
    try {
      await steps.accepted(r, ref);
    } catch {
      // A failed read after the answer is only that read: the message is written.
    }
    return "sent";
  } finally {
    o.release(key);
  }
}

const fallback = new Outbox();
export const OutboxContext = createContext<Outbox | null>(null);
/** The signed-in account's store (a screen outside `AccountData` — a test — gets one of its own). */
export const useOutbox = () => useContext(OutboxContext) ?? fallback;
