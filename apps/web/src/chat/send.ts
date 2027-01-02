import type { InfiniteData, QueryClient } from "@tanstack/react-query";
import type { Message, Run, StartRunResponse, UploadedFile } from "@agentlee/shared";
import { ApiError, conversations } from "../api.js";
import { markReplyStartedHere, markStartedHere } from "../artifacts/ArtifactCard.js";
import { CONVERSATIONS_KEY } from "../Sidebar.js";
import { rereadQuery } from "./reread.js";
import { listsOf } from "./big-upload.js";
import { dispatchSend, followsAnswer, rowOf, type Outbox, type SendRef } from "./outbox.js";

/**
 * The one way a message of a conversation is sent (#308) — the conversation's composer, "다시 보내기", and the new chat
 * once its conversation is made: the account's query cache and outbox only, so it goes on whether or not a screen is
 * still there. What only a screen does (scrolling) stays with the screen.
 */

/**
 * The files a written message took: no longer unsent in the cached list (never offered again as chips). The account's
 * lists (#376 U3 I3-4): a change of the conversation's list, numbered — a read started before it never brings them
 * back unsent; the list is read again (a read started now is newer).
 */
export function markFilesSent(
  qc: QueryClient,
  conversationId: string,
  fileIds: readonly string[],
  messageId: string,
) {
  if (!fileIds.length) return;
  const key = ["files", conversationId];
  const lists = listsOf(qc);
  if (lists) {
    lists.sent(conversationId, fileIds, messageId);
    void qc.invalidateQueries({ queryKey: key });
    return;
  }
  const went = new Set(fileIds);
  const mark = () =>
    qc.setQueryData<UploadedFile[]>(key, (list) =>
      list?.map((f) => (went.has(f.id) && f.messageId === null ? { ...f, messageId } : f)),
    );
  mark();
  // A list read sent before this (the files still unsent then) must not land after it: cancelled, read again.
  void qc.cancelQueries({ queryKey: key }).then(() => {
    mark();
    void qc.invalidateQueries({ queryKey: key });
  });
}

/** The user message a 🔬 question's answer names (its id), if it says one. */
export const messageIdOf = (m: unknown): string | undefined => {
  const id = (m as { id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? id : undefined;
};

/**
 * The answer written with a user message (the same transaction): the same revision, after it, replacing nothing —
 * never a later regeneration (another tab's), whose run is not this tab's.
 */
export function firstReplyOf(own: Message, rows: readonly Message[]): Message | undefined {
  return rows
    .filter(
      (r) => r.role === "assistant" && r.seq > own.seq && r.revision === own.revision && r.replaces === null,
    )
    .reduce<Message | undefined>((a, r) => (!a || r.seq < a.seq ? r : a), undefined);
}

/**
 * When the question was written that this reply answers (#655: the time it has been waited for). Undefined while the
 * list does not show the two together, and for one made again.
 */
export function askedAt(replyId: string, rows: readonly Message[]): number | undefined {
  const at = rows.findIndex((m) => m.id === replyId);
  const own = rows.slice(0, Math.max(at, 0)).findLast((m) => m.role === "user");
  return own && firstReplyOf(own, rows)?.id === replyId ? own.createdAt : undefined;
}

/**
 * The list of a conversation as read now: the entries it shows (or shows replaced) are done. Their files count as
 * sent in the cached file list; a run started by one shown before its answer is read again (never taken from a late
 * answer).
 */
export function settleFromList(qc: QueryClient, o: Outbox, conversationId: string, rows: readonly Message[]) {
  const shown = o.snapshot().flatMap((e) => {
    if (e.target !== conversationId) return [];
    // Edited elsewhere: its files went on with the version that replaced it.
    const row =
      rowOf(e, rows) ??
      rows.find(
        (r) =>
          (!!e.tag && !!r.replacedSendTags?.includes(e.tag)) ||
          (!!e.confirmed && r.replaces === e.confirmed.id),
      );
    // Its reply: the first answer written with it (the same transaction: same revision, right after it, replacing
    // nothing — never a later regeneration, another tab's) — this tab's run, before any answer names it (an
    // artifact it makes opens by itself, as for any send of this tab).
    const own = rowOf(e, rows);
    const reply = own ? firstReplyOf(own, rows) : undefined;
    return row ? [{ fileIds: e.fileIds, row: row.id, reply: reply?.id }] : [];
  });
  const done = o.settleListed(conversationId, rows);
  for (const s of shown) {
    markFilesSent(qc, conversationId, s.fileIds, s.row);
    if (s.reply) markReplyStartedHere(s.reply);
  }
  if (done.some((e) => !e.confirmed)) void qc.invalidateQueries({ queryKey: ["active-run", conversationId] });
  return done;
}

const messagesKey = (id: string) => ["messages", id] as const;
const watched = (qc: QueryClient, id: string) =>
  (qc
    .getQueryCache()
    .find({ queryKey: messagesKey(id) })
    ?.getObserversCount() ?? 0) > 0;

/**
 * A changed message as its answer brings it, in the place of the one it replaced and with nothing after it (cut off by
 * the server): what the list shows until it is read again — that read failing too (#570).
 */
export function showChanged(qc: QueryClient, id: string, messageId: string, { message }: StartRunResponse) {
  type Pages = InfiniteData<{ items: Message[]; nextBefore: number | null }>;
  qc.setQueryData<Pages>(messagesKey(id), (old) => {
    const was = old?.pages.flatMap((p) => p.items).find((m) => m.id === messageId);
    if (!old || !was) return old;
    const items = (all: Message[]) =>
      all.flatMap((m) => (m.id === messageId ? (message ?? []) : m.seq < was.seq ? m : []));
    return { ...old, pages: old.pages.map((p) => ({ ...p, items: items(p.items) })) };
  });
}

export function sendEntry(qc: QueryClient, o: Outbox, key: string) {
  return dispatchSend(o, key, {
    post: (e) => conversations.send(e.target!, e.text, {}, [...e.fileIds], e.key, o.account),
    // Its run is followed — unless the list showed the message first (the run was read then), its end was seen
    // already, or something newer is followed: the run is read again instead.
    follow: async (r, ref: SendRef) => {
      const id = ref.target;
      markStartedHere(r.run.id);
      o.runOf.set(ref.key, r.run.id);
      markFilesSent(qc, id, ref.fileIds, r.message.id);
      const shown = !o.get(ref.key);
      if (!shown && followsAnswer(qc.getQueryData<Run | null>(["active-run", id]), r.run, o.ended)) {
        o.markStarted(id, r.run.id);
        // An `active-run` read still in flight would answer from before this run: cancelled first.
        await qc.cancelQueries({ queryKey: ["active-run", id] });
        qc.setQueryData(["active-run", id], r.run);
      } else void qc.invalidateQueries({ queryKey: ["active-run", id] });
    },
    accepted: async (_r, ref) => {
      const id = ref.target;
      void qc.invalidateQueries({ queryKey: CONVERSATIONS_KEY });
      const read = await rereadQuery(qc, messagesKey(id));
      void qc.invalidateQueries({ queryKey: ["files", id] });
      // A list read after the answer, on screen, without it: replaced in another tab meanwhile — not shown again.
      // Not read: it stays until a list shows it (#645).
      // Nobody shows that conversation: accepted is all there is to know — the list is read when it opens.
      if (read || !watched(qc, id)) o.dropConfirmed(ref.key);
    },
    // No answer: the list may show it all the same (written after all) — read it again, and the run. With no screen
    // on it, the list is read here.
    unknown: (ref) => {
      const id = ref.target;
      void qc.invalidateQueries({ queryKey: ["active-run", id] });
      if (watched(qc, id)) return void rereadQuery(qc, messagesKey(id));
      void conversations
        .messages(id)
        .then((page) => {
          if (o.closed) return;
          // Settled off screen: the cached list (fresh, without it) is read again when the conversation opens.
          if (settleFromList(qc, o, id, page.items).length)
            void qc.invalidateQueries({ queryKey: messagesKey(id) });
        })
        .catch((err: unknown) => {
          // Its conversation is gone (the server says so): the new chat takes care of it.
          if (err instanceof ApiError && err.status === 404 && err.code === "not_found") o.targetGone(id);
        });
    },
  });
}
