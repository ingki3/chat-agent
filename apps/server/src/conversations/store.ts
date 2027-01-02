import crypto from "node:crypto";
import { and, asc, desc, eq, gt, gte, lt, ne, or, sql } from "drizzle-orm";
import {
  autoTitle,
  MessagePart,
  publicParts,
  type ChatSettings,
  type FallbackNotice,
  type Conversation,
  type Message,
  type RuntimeId,
} from "@agentlee/shared";
import type { Db } from "../db/client.js";
import { conversations, messages, runtimeSessions } from "../db/schema.js";
import { callShown, kindIn, readRecorded, takeCall } from "../artifacts/shown.js";
import {
  knownSecrets,
  PartsScrubCache,
  scrubKnown,
  scrubParts,
  type KnownSecrets,
} from "../secrets/known.js";
import { finalText, SecretBlocked, storedParts } from "../secrets/serialized.js";
import { isPlaceList, judgePlaceLists, servedParts, type MessageShell } from "./place-lists.js";
import { SUMMARY_SWITCH_NOTE } from "../runtime/context.js";
import { EVENT_RETENTION_MS } from "../runtime/retention.js";

export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type SessionRow = typeof runtimeSessions.$inferSelect;

/** How long after its start a runtime session is kept — and resumed (#470): 48 hours, one limit for both. */
export const SESSION_KEEP_MS = 48 * 60 * 60_000;
/** A session started at this instant or before is over: never resumed (`openSession`), and retired (`retire`). */
export const sessionCutoff = (now: number): number => now - SESSION_KEEP_MS;

export const DEFAULT_TITLE = "새 대화";

/** Called inside the delete transaction, before rows go — files, artifacts and shares hook in here (#54). */
export type DeleteHook = (conversationId: string) => void;
/**
 * Called inside the transaction that takes messages out of the active history (edit / regenerate), with their ids —
 * the 내 지침 deletion linkage hooks in here (#144, docs/memory-spec.md §10).
 */
export type DeactivateHook = (conversationId: string, messageIds: string[]) => void;
/**
 * Called right after the delete transaction committed, with the row that went — files on disk go here (#22). The
 * caller of `delete` holds the file-write lock (`app.fileWrites`), so a backup never sees half of it.
 */
export type DeletedHook = (conversation: ConversationRow) => void;

/** The conversation's settings for its next message (#19), or null while none was usable yet. */
export function settingsOf(c: ConversationRow): ChatSettings | null {
  if (c.runtime !== "claude-code" && c.runtime !== "codex") return null;
  if (!c.model) return null;
  return { runtime: c.runtime, model: c.model, effort: c.effort ?? null, useShared: c.useShared };
}

const noticeFor = (s: ChatSettings, limitedUntil: number | undefined) => ({
  runtime: s.runtime,
  model: s.model,
  ...(limitedUntil !== undefined ? { limitedUntil } : {}),
});
/** A stored fallback notice, checked (null when it is not one). */
function noticeOf(v: unknown): FallbackNotice | null {
  const n = v as { runtime?: unknown; model?: unknown; limitedUntil?: unknown } | null;
  if (!n || (n.runtime !== "claude-code" && n.runtime !== "codex") || typeof n.model !== "string")
    return null;
  return {
    runtime: n.runtime,
    model: n.model,
    ...(typeof n.limitedUntil === "number" ? { limitedUntil: n.limitedUntil } : {}),
  };
}

/** What a reply was answered with — the divider rule compares these (#19). */
export type AnsweredWith = {
  runtime: string;
  model: string;
  effort: string | null;
  label: string;
  /** A switch to another runtime that hands over a summary (#45): its divider says so (FR-3.5). */
  summarized?: boolean;
};

/** `owned`: whether the caller owns it — every route but the shared read (`GET …/:id`) is the owner's own. */
export function toConversation(
  c: ConversationRow,
  owned = true,
  card?: Pick<MessageRow, "id" | "seq">,
): Conversation {
  return {
    ...(card ? { meetingCardId: card.id, meetingCardSeq: card.seq } : {}),
    owned,
    id: c.id,
    // Known secrets never leave in an API response (review round 23) — also ones registered after this was stored.
    title: scrubKnown(c.title),
    pinned: c.pinned,
    kind: c.kind,
    lastRuntime: (c.lastRuntime as RuntimeId | null) ?? null,
    forkedFrom: c.forkedFrom ?? null,
    revision: c.revision,
    researchMode: c.researchMode,
    settings: settingsOf(c),
    fallbackNotice: noticeOf(c.fallbackNotice),
    newResult: c.newResultAt !== null && c.newResultAt !== undefined,
    newResultMessageId:
      c.newResultAt !== null && c.newResultAt !== undefined ? (c.newResultMessageId ?? null) : null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

/** A message as the API sends it, around its parts (`toMessage`'s fields, in its order — #362 `judgePlaceLists`). */
export function messageShell(
  m: Pick<
    MessageRow,
    | "id"
    | "conversationId"
    | "seq"
    | "role"
    | "runtime"
    | "model"
    | "effort"
    | "status"
    | "revision"
    | "replaces"
    | "createdAt"
  >,
): MessageShell {
  return {
    before: { id: m.id, conversationId: m.conversationId, seq: m.seq, role: m.role },
    after: {
      runtime: (m.runtime as RuntimeId | null) ?? null,
      model: m.model ?? null,
      effort: m.effort ?? null,
      status: m.status,
      revision: m.revision,
      replaces: m.replaces ?? null,
      createdAt: m.createdAt,
    },
  };
}

/**
 * The public part indices of a stored message that have a place list's update a replay can still send (#362 round 5):
 * a `part_update` of that message stored for a run of it whose events have not expired (`RunManager.eventsExpired` —
 * the stream answers 410 after that — and `purgeEvents`). None for a fork's copy (no run of its own).
 */
export function replayableUpdates(
  db: Db,
  m: Pick<MessageRow, "id" | "conversationId">,
  now: number,
): Set<number> {
  const rows = db.$client
    .prepare(
      `select json_extract(e.data, '$.partIndex') as i from run_events e join runs r on r.id = e.run_id
       where r.conversation_id = ? and r.assistant_message_id = ? and (r.ended_at is null or r.ended_at >= ?)
         and json_extract(e.data, '$.type') = 'part_update' and json_extract(e.data, '$.messageId') = ?`,
    )
    .all(m.conversationId, m.id, now - EVENT_RETENTION_MS, m.id) as { i: unknown }[];
  return new Set(rows.flatMap((r) => (typeof r.i === "number" ? [r.i] : [])));
}

const searchTextOf = (parts: MessagePart[]) =>
  publicParts(parts)
    .map((p) => (p.type === "text" ? p.text : ""))
    .join("\n");

type Cursor = { p: number; u: number; i: string };
const encodeCursor = (c: ConversationRow) =>
  Buffer.from(JSON.stringify({ p: c.pinned ? 1 : 0, u: c.updatedAt, i: c.id } satisfies Cursor)).toString(
    "base64url",
  );
function decodeCursor(s: string): Cursor | undefined {
  try {
    const c = JSON.parse(Buffer.from(s, "base64url").toString("utf8")) as Cursor;
    return typeof c.p === "number" && typeof c.u === "number" && typeof c.i === "string" ? c : undefined;
  } catch {
    return undefined;
  }
}
const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** "다시 생성" of an answer something was said after (#600): nothing was changed. */
export class LaterMessageError extends Error {}
/** #724: a change that would take the meeting's card out of the history: nothing was changed. */
export class MeetingCardError extends Error {}
/**
 * #724: the id of a conversation's meeting card, made from the conversation's own: one card at most (the messages'
 * primary key), and its place is known whatever becomes of its words.
 */
export const meetingCardId = (conversationId: string): string =>
  crypto
    .createHash("sha256")
    .update(`meeting-card:${conversationId}`)
    .digest("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");
/** A message to change has something after it that the asking screen does not show (#606): nothing was changed. */
export class UnseenMessageError extends Error {}

export class ConversationStore {
  private readonly deleteHooks: DeleteHook[] = [];
  private readonly deletedHooks: DeletedHook[] = [];
  private readonly deactivateHooks: DeactivateHook[] = [];
  /**
   * Scrub results per parts array a caller saves again and again (the run manager's reply, at every tool event —
   * #155): its next save scans only what changed. Gone with the array.
   */
  private readonly partsScrub = new WeakMap<object, PartsScrubCache>();
  /**
   * #362 round 5: the values not yet applied to every stored row — the background rescrub's (`settlePlacesBy`);
   * undefined when none. Without one every value may be new to a row.
   */
  private unsettled: () => KnownSecrets | undefined = () => knownSecrets;

  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  /** #362 round 5: where the values not yet applied to every stored row come from (`StoredRescrub.unsettled`). */
  settlePlacesBy(unsettled: () => KnownSecrets | undefined): void {
    this.unsettled = unsettled;
  }

  /**
   * Public form of a message — for every API response: internal parts (reasoning) removed, text parts scrubbed as one
   * text (a secret split around a tool call is found too, round 26). Its place lists (#362) are stored as their one
   * judgement makes them (`judgePlaceLists`: every writer judges) and sent as stored (`servedParts`); while some values
   * are not yet applied to every stored row and one of them matches anything of the message, judged again with every
   * value (round 5, design v3 2.3 — the reads in between give what the rescrub will store).
   */
  read(m: MessageRow): Message {
    const shell = messageShell(m);
    const parts = MessagePart.array().parse(m.parts);
    const served = parts.some(isPlaceList)
      ? servedParts(parts, shell, {
          events: () => replayableUpdates(this.db, m, this.now()),
          look: this.unsettled(),
        })
      : scrubParts(publicParts(parts));
    // A call that made or changed a document shows what the document may (#533, #543); one that read it, not its text
    // (#545) — by the tool's name as stored: `served` has the same parts, scrubbed.
    const kindOf = kindIn(this.db, m.conversationId);
    const stored = publicParts(parts);
    const names = new Map<string, string>();
    const shown = served.map((p, k) => {
      const as = stored[k]!;
      if (as.type === "tool_call") names.set(as.id, as.name);
      if (p.type === "tool_call") return { ...p, input: callShown(p.name, p.input, kindOf, true) };
      if (p.type === "tool_result" && as.type === "tool_result")
        return { ...p, output: readRecorded(takeCall(names, as.callId), p.output) };
      return p;
    });
    return { ...shell.before, parts: shown, ...shell.after } as Message;
  }

  onDelete(hook: DeleteHook): void {
    this.deleteHooks.push(hook);
  }

  onDeleted(hook: DeletedHook): void {
    this.deletedHooks.push(hook);
  }

  onDeactivate(hook: DeactivateHook): void {
    this.deactivateHooks.push(hook);
  }

  get(id: string): ConversationRow | undefined {
    return this.db.select().from(conversations).where(eq(conversations.id, id)).get();
  }

  create(
    ownerId: string,
    opts: {
      title?: string | undefined;
      kind?: ConversationRow["kind"];
      forkedFrom?: string;
      /** Start settings (#19): the user's defaults after the FR-12.6 fallback, or the chip's choice. */
      settings?: ChatSettings | null | undefined;
      /** The start used the fallback: show the notice once. */
      fallback?: boolean | undefined;
      /** The default was at a usage limit until then (the notice says so). */
      limitedUntil?: number | undefined;
    } = {},
  ): ConversationRow {
    const t = this.now();
    const row = {
      id: crypto.randomUUID(),
      ownerId,
      title: opts.title === undefined ? DEFAULT_TITLE : scrubKnown(opts.title),
      titleSource: opts.title ? ("user" as const) : ("auto" as const),
      pinned: false,
      kind: opts.kind ?? ("normal" as const),
      forkedFrom: opts.forkedFrom ?? null,
      lastRuntime: null,
      revision: 0,
      researchMode: false,
      runtime: opts.settings?.runtime ?? null,
      model: opts.settings?.model ?? null,
      effort: opts.settings?.effort ?? null,
      useShared: opts.settings?.useShared ?? false,
      fallbackNotice: opts.settings && opts.fallback ? noticeFor(opts.settings, opts.limitedUntil) : null,
      nextSeq: 1,
      newResultAt: null,
      newResultMessageId: null,
      createdAt: t,
      updatedAt: t,
    };
    this.db.insert(conversations).values(row).run();
    return row;
  }

  /**
   * The chip's change (#19), or the first resolution of a conversation that had none: from the next message on.
   * Not activity (the "recent" order stays). A change by the chip ends a pending fallback notice — it was about how
   * the conversation started, and the chip now shows the user's own choice.
   */
  setSettings(id: string, s: ChatSettings, opts: { fallback?: boolean; limitedUntil?: number } = {}): void {
    this.db
      .update(conversations)
      .set({
        runtime: s.runtime,
        model: s.model,
        effort: s.effort,
        useShared: s.useShared,
        fallbackNotice: opts.fallback ? noticeFor(s, opts.limitedUntil) : null,
      })
      .where(eq(conversations.id, id))
      .run();
  }

  /**
   * Takes the fallback notice (#19): one statement clears it and returns what it was, so of any number of callers —
   * tabs, reloads, concurrent requests — exactly one gets it. Null for everyone else.
   */
  consumeFallbackNotice(id: string): FallbackNotice | null {
    // RETURNING gives the new value (null), so: read and clear in one immediate transaction; the clear only counts
    // when it still found the notice (changes = 1).
    const n = this.db.$client
      .transaction(() => {
        const row = this.db.$client
          .prepare(
            "select fallback_notice as n from conversations where id = ? and fallback_notice is not null",
          )
          .get(id) as { n: string } | undefined;
        if (!row) return undefined;
        const r = this.db.$client
          .prepare(
            "update conversations set fallback_notice = null where id = ? and fallback_notice is not null",
          )
          .run(id);
        return r.changes === 1 ? row.n : undefined;
      })
      .immediate();
    if (!n) return null;
    try {
      return noticeOf(JSON.parse(n));
    } catch {
      return null;
    }
  }

  /**
   * `── 여기부터 Codex · ○○ ──` (FR-3.5, #19): makes the history right before the reply about to be written say who
   * answers it. Written when the change takes effect — the next message — so a change undone before sending leaves no
   * divider, and the first reply of a conversation gets none.
   *
   * The dividers after the last active reply belong to the turn being written: after an edit or a regeneration cut
   * the history they may be left over from the replaced turn (review #101 P2). Exactly one survives when it already
   * names who answers now; the others leave the history (kept, like every cut message, with the revision); a new one
   * is appended only when none fits.
   */
  syncSwitchDivider(conversationId: string, next: AnsweredWith): MessageRow | undefined {
    const active = this.db
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.active, true)))
      .orderBy(asc(messages.seq))
      .all();
    const prev = active.findLast((m) => m.role === "assistant" && m.runtime !== null && m.model !== null);
    const pending = active.filter(
      (m) =>
        m.role === "system" &&
        (!prev || m.seq > prev.seq) &&
        (m.parts as MessagePart[]).some((p) => p.type === "divider" && p.kind === "runtime_switch"),
    );
    let label: string | null = null;
    if (prev) {
      const sameModel = prev.runtime === next.runtime && prev.model === next.model;
      if (!sameModel || (prev.effort ?? null) !== next.effort)
        // Only the effort changed: say so, or the divider would name what answered before too.
        label = `여기부터 ${sameModel && next.effort ? `${next.label} · 추론 ${next.effort}` : next.label}`;
      // Another runtime starts from the summary and the recent messages (#45, FR-3.5).
      if (label !== null && prev.runtime !== next.runtime && next.summarized)
        label = `${label} · ${SUMMARY_SWITCH_NOTE}`;
    }
    const keep =
      label === null
        ? undefined
        : pending.find((m) => {
            const d = (m.parts as MessagePart[])[0];
            return (
              d?.type === "divider" &&
              d.label === label &&
              d.runtime === next.runtime &&
              d.model === next.model
            );
          });
    const stale = pending.filter((m) => m !== keep);
    if (stale.length) {
      const revision = this.get(conversationId)!.revision;
      for (const m of stale)
        this.db
          .update(messages)
          .set({ active: false, archivedAtRevision: revision })
          .where(eq(messages.id, m.id))
          .run();
    }
    if (label === null || keep) return keep;
    return this.append(conversationId, {
      role: "system",
      parts: [
        {
          type: "divider",
          kind: "runtime_switch",
          label,
          runtime: next.runtime as RuntimeId,
          model: next.model,
        },
      ],
    });
  }

  /**
   * The owner's conversations: pinned first, then most recently updated. `q` matches the title or the public
   * text of active messages. Keyset pagination with an opaque cursor.
   */
  list(
    ownerId: string,
    opts: {
      q?: string | undefined;
      pinned?: boolean | undefined;
      limit: number;
      cursor?: string | undefined;
    },
  ): { items: ConversationRow[]; nextCursor: string | null } {
    const conds = [eq(conversations.ownerId, ownerId)];
    if (opts.pinned !== undefined) conds.push(eq(conversations.pinned, opts.pinned));
    if (opts.q) {
      const pattern = `%${likeEscape(opts.q)}%`;
      conds.push(
        or(
          sql`${conversations.title} like ${pattern} escape '\\'`,
          sql`exists (select 1 from ${messages} where ${messages.conversationId} = ${conversations.id}
                and ${messages.active} = 1 and ${messages.searchText} like ${pattern} escape '\\')`,
        )!,
      );
    }
    const cur = opts.cursor ? decodeCursor(opts.cursor) : undefined;
    if (cur) {
      const pinnedNum = sql`(case when ${conversations.pinned} then 1 else 0 end)`;
      conds.push(
        or(
          sql`${pinnedNum} < ${cur.p}`,
          and(sql`${pinnedNum} = ${cur.p}`, lt(conversations.updatedAt, cur.u)),
          and(sql`${pinnedNum} = ${cur.p}`, eq(conversations.updatedAt, cur.u), lt(conversations.id, cur.i)),
        )!,
      );
    }
    const rows = this.db
      .select()
      .from(conversations)
      .where(and(...conds))
      .orderBy(desc(conversations.pinned), desc(conversations.updatedAt), desc(conversations.id))
      .limit(opts.limit + 1)
      .all();
    const items = rows.slice(0, opts.limit);
    return { items, nextCursor: rows.length > opts.limit ? encodeCursor(items.at(-1)!) : null };
  }

  /** Not activity (#712): "recent" is by when something was last said. */
  rename(id: string, title: string): void {
    this.db
      .update(conversations)
      .set({ title: scrubKnown(title), titleSource: "user" })
      .where(eq(conversations.id, id))
      .run();
  }

  /**
   * The title made from the first question (#557), scrubbed. Only while the user has given none, and while that question
   * is still in the history: one edited meanwhile leaves nothing in a title others may see. Not activity.
   */
  setAutoTitle(id: string, questionId: string, title: string): void {
    this.db
      .update(conversations)
      .set({ title: finalText(title) })
      .where(
        and(
          eq(conversations.id, id),
          eq(conversations.titleSource, "auto"),
          sql`exists (select 1 from ${messages} where ${messages.id} = ${questionId} and ${messages.active} = 1)`,
        ),
      )
      .run();
  }

  /** The first question the conversation ever had, whether or not it is still in the history (#557). */
  firstUserMessageId(id: string): string | undefined {
    return this.db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.conversationId, id), eq(messages.role, "user")))
      .orderBy(asc(messages.seq))
      .limit(1)
      .get()?.id;
  }

  /** 자료 조사 모드 (FR-5.5). Not activity either; the next run picks it up (new instructions → fresh session). */
  setResearchMode(id: string, researchMode: boolean): void {
    this.db.update(conversations).set({ researchMode }).where(eq(conversations.id, id)).run();
  }

  /**
   * A schedule run left a result here (#56, FR-8.3): the sidebar's "새 결과" until the owner opens the conversation.
   * It is activity: the conversation moves up the "recent" list.
   */
  markNewResult(id: string, messageId: string | null): void {
    const t = this.now();
    this.db
      .update(conversations)
      .set({ newResultAt: t, newResultMessageId: messageId, updatedAt: t })
      .where(eq(conversations.id, id))
      .run();
  }

  /**
   * The owner has seen the result (#56). Not activity. With `messageId`: only when that is still the result marked
   * (a newer one stays). True when one was cleared.
   */
  clearNewResult(id: string, messageId?: string): boolean {
    return (
      this.db
        .update(conversations)
        .set({ newResultAt: null, newResultMessageId: null })
        .where(
          and(
            eq(conversations.id, id),
            sql`${conversations.newResultAt} is not null`,
            messageId === undefined
              ? undefined
              : sql`coalesce(${conversations.newResultMessageId}, '') = ${messageId}`,
          ),
        )
        .run().changes > 0
    );
  }

  /** #724: an ordinary conversation becomes a meeting's — its owner's only from now on. False: not an ordinary one. */
  becomeMeeting(id: string): boolean {
    return (
      this.db
        .update(conversations)
        .set({ kind: "meeting" })
        .where(and(eq(conversations.id, id), eq(conversations.kind, "normal")))
        .run().changes === 1
    );
  }

  /** #724: the message its meeting's card stands at; none: no card in the history (a meeting from before the card). */
  meetingCard(conversationId: string): MessageRow | undefined {
    const m = this.message(conversationId, meetingCardId(conversationId));
    return m?.active ? m : undefined;
  }

  /** The conversation as its owner's own requests answer it, with its meeting's card. */
  own(id: string): Conversation {
    return toConversation(this.get(id)!, true, this.meetingCard(id));
  }

  setPinned(id: string, pinned: boolean): void {
    // Pinning is not activity: updatedAt (the "recent" order) stays.
    this.db.update(conversations).set({ pinned }).where(eq(conversations.id, id)).run();
  }

  /**
   * Deletes the conversation, its messages and runtime sessions; extension hooks run first, in one transaction, and
   * `onDeleted` hooks after it committed. Callers hold `app.fileWrites` (the conversation may have files).
   */
  delete(id: string): void {
    const row = this.db.$client.transaction(() => {
      const row = this.get(id);
      for (const hook of this.deleteHooks) hook(id);
      this.db.delete(conversations).where(eq(conversations.id, id)).run();
      return row;
    })();
    if (row) for (const hook of this.deletedHooks) hook(row);
  }

  /** Appends to the current history. The conversation's first user message, and no other, names an untitled one. */
  append(
    conversationId: string,
    m: {
      role: MessageRow["role"];
      parts: MessagePart[];
      runtime?: string | null;
      model?: string | null;
      effort?: string | null;
      connectionId?: string | null;
      status?: MessageRow["status"];
      replaces?: string | null;
      /** An id of its own (the meeting's card, #724). */
      id?: string;
    },
  ): MessageRow {
    return this.db.$client.transaction(() => {
      const conv = this.get(conversationId);
      if (!conv) throw new Error("conversation not found");
      const t = this.now();
      const draft = {
        id: m.id ?? crypto.randomUUID(),
        conversationId,
        seq: conv.nextSeq,
        role: m.role,
        runtime: m.runtime ?? null,
        model: m.model ?? null,
        effort: m.effort ?? null,
        status: m.status ?? "complete",
        revision: conv.revision,
        replaces: m.replaces ?? null,
        createdAt: t,
      };
      // Known secrets are never stored (review round 23): not in a message, not in the title made from it — and not in
      // the parts' JSON text as stored (#297); one that cannot be taken out is not written. Its place lists (a fork's
      // copy) as their one judgement makes them (#362 rounds 4–5: a new message has no update event of its own).
      const fin = storedParts(
        judgePlaceLists(MessagePart.array().parse(m.parts), messageShell(draft), { events: new Set() })
          .stored,
      );
      if (!fin.ok) throw new SecretBlocked();
      const parts = fin.value;
      const row: MessageRow = {
        ...draft,
        parts,
        searchText: finalText(searchTextOf(parts)),
        connectionId: m.connectionId ?? null,
        active: true,
        supersededBy: null,
        archivedAtRevision: null,
      };
      this.db.insert(messages).values(row).run();
      const firstUserText =
        m.role === "user" &&
        conv.titleSource === "auto" &&
        conv.title === DEFAULT_TITLE &&
        this.firstUserMessageId(conversationId) === row.id
          ? parts.find((p) => p.type === "text")
          : undefined;
      this.db
        .update(conversations)
        .set({
          nextSeq: conv.nextSeq + 1,
          updatedAt: t,
          ...(m.runtime ? { lastRuntime: m.runtime } : {}),
          ...(firstUserText?.type === "text" ? { title: finalText(autoTitle(firstUserText.text)) } : {}),
        })
        .where(eq(conversations.id, conversationId))
        .run();
      if (m.replaces)
        this.db.update(messages).set({ supersededBy: row.id }).where(eq(messages.id, m.replaces)).run();
      return row;
    })();
  }

  /**
   * Updates a message being generated (parts so far, final status). False: its parts were not written — a known value
   * could not be taken out of them (#297); the message keeps what it had and the caller decides what that means.
   */
  updateMessage(
    id: string,
    patch: {
      parts?: MessagePart[];
      status?: MessageRow["status"];
      runtime?: string;
      model?: string;
      effort?: string | null;
      connectionId?: string | null;
    },
  ): boolean {
    let parts: MessagePart[] | undefined;
    let searchText: string | undefined;
    if (patch.parts) {
      let cache = this.partsScrub.get(patch.parts);
      if (!cache) this.partsScrub.set(patch.parts, (cache = new PartsScrubCache()));
      // #297: the parts' JSON text and the search text checked as they are stored — from where they grew (#155). Parts
      // a known value cannot be taken out of are not written (the message keeps what it had).
      const fin = storedParts(MessagePart.array().parse(patch.parts), { cache });
      if (fin.ok) {
        parts = fin.value;
        searchText = finalText(searchTextOf(parts), { cache, name: "search" });
      }
    }
    const set = {
      ...(parts ? { parts, searchText: searchText! } : {}),
      ...(patch.status ? { status: patch.status } : {}),
      ...(patch.runtime ? { runtime: patch.runtime } : {}),
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.effort !== undefined ? { effort: patch.effort } : {}),
      ...(patch.connectionId !== undefined ? { connectionId: patch.connectionId } : {}),
    };
    if (Object.keys(set).length) this.db.update(messages).set(set).where(eq(messages.id, id)).run();
    return !patch.parts || parts !== undefined;
  }

  /**
   * #362 design v5 2.4 (step 4): a message's parts already as storage writes them — a fixed point of `storedParts`
   * (`placesStored` made them so: checked again, they would be given back as they are) — written as they are, with
   * their search text (`finalText`; with `cache`, from where it grew).
   */
  writeStoredParts(id: string, parts: MessagePart[], cache?: PartsScrubCache): void {
    const searchText = finalText(searchTextOf(parts), cache ? { cache, name: "search" } : {});
    this.db.update(messages).set({ parts, searchText }).where(eq(messages.id, id)).run();
  }

  messageById(id: string): MessageRow | undefined {
    return this.db.select().from(messages).where(eq(messages.id, id)).get();
  }

  message(conversationId: string, messageId: string): MessageRow | undefined {
    return this.db
      .select()
      .from(messages)
      .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId)))
      .get();
  }

  /** One page of the active history (oldest → newest) and whether older messages exist. */
  messagePage(
    conversationId: string,
    opts: { before?: number | undefined; limit: number },
  ): { items: MessageRow[]; hasMore: boolean } {
    const rows = this.messages(conversationId, { ...opts, limit: opts.limit + 1 });
    const hasMore = rows.length > opts.limit;
    return { items: hasMore ? rows.slice(1) : rows, hasMore };
  }

  /** Active history, newest page first by `before`, returned oldest → newest. */
  messages(conversationId: string, opts: { before?: number | undefined; limit: number }): MessageRow[] {
    const rows = this.db
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conversationId),
          eq(messages.active, true),
          opts.before === undefined ? undefined : lt(messages.seq, opts.before),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(opts.limit)
      .all();
    return rows.reverse();
  }

  /** Every version of a message: follows `replaces` back and `supersededBy` forward. Oldest first. */
  versions(conversationId: string, messageId: string): MessageRow[] {
    let first = this.message(conversationId, messageId);
    if (!first) return [];
    const seen = new Set<string>([first.id]);
    while (first.replaces) {
      const prev = this.message(conversationId, first.replaces);
      if (!prev || seen.has(prev.id)) break;
      seen.add(prev.id);
      first = prev;
    }
    const out = [first];
    while (out.at(-1)!.supersededBy) {
      const next = this.message(conversationId, out.at(-1)!.supersededBy!);
      if (!next || out.some((m) => m.id === next.id)) break;
      out.push(next);
    }
    return out;
  }

  /**
   * Rewrites history from `messageId` on (edit / regenerate): that message and everything after it leave the
   * history but are kept, the revision goes up, and runtime sessions that saw the old history are invalidated.
   * Returns the new revision.
   */
  private truncateFrom(conv: ConversationRow, target: MessageRow): number {
    // #724: the meeting's card stays (its transcript, its end and its minutes are on it).
    if ((this.meetingCard(conv.id)?.seq ?? -1) >= target.seq) throw new MeetingCardError();
    const revision = conv.revision + 1;
    // A schedule's result that leaves the history now (regenerated, or an earlier message edited — the owner is at
    // it, so it has been seen): its "새 결과" goes with it. Only that result's: a newer one stays (review #116).
    this.db
      .update(conversations)
      .set({ newResultAt: null, newResultMessageId: null })
      .where(
        and(
          eq(conversations.id, conv.id),
          sql`${conversations.newResultMessageId} in (select ${messages.id} from ${messages}
            where ${messages.conversationId} = ${conv.id} and ${messages.active} = 1 and ${messages.seq} >= ${target.seq})`,
        ),
      )
      .run();
    const leaving = this.db
      .update(messages)
      .set({ active: false, archivedAtRevision: revision })
      .where(
        and(eq(messages.conversationId, conv.id), eq(messages.active, true), gte(messages.seq, target.seq)),
      )
      .returning({ id: messages.id })
      .all()
      .map((m) => m.id);
    for (const hook of this.deactivateHooks) hook(conv.id, leaving);
    this.db
      .update(conversations)
      .set({ revision, updatedAt: this.now() })
      .where(eq(conversations.id, conv.id))
      .run();
    this.invalidateSessions(conv.id);
    return revision;
  }

  /** Whether a message or an answer (not a divider) of the history comes after `seq`. */
  private saidAfter(conversationId: string, seq: number): boolean {
    const later = and(
      eq(messages.conversationId, conversationId),
      eq(messages.active, true),
      ne(messages.role, "system"),
      gt(messages.seq, seq),
    );
    return !!this.db.select({ id: messages.id }).from(messages).where(later).get();
  }

  /** "수정 후 다시 보내기": replaces an active user message; later messages are cut off (kept as versions). */
  edit(
    conversationId: string,
    messageId: string,
    text: string,
    /** Runs after the cut, before the new message (the switch divider, #19). */
    afterCut?: () => void,
    /** The last message the asking screen shows (#606): what was said after it is not cut off unseen. */
    lastSeq?: number,
  ): MessageRow | undefined {
    return this.db.$client.transaction(() => {
      const conv = this.get(conversationId);
      const target = this.message(conversationId, messageId);
      if (!conv || !target || !target.active || target.role !== "user") return undefined;
      if (lastSeq !== undefined && this.saidAfter(conversationId, lastSeq)) throw new UnseenMessageError();
      this.truncateFrom(conv, target);
      afterCut?.();
      // The edit changes the text only: files sent with the message stay with it (#22 review 2). The files' own
      // link moves in the same transaction (`FileStore.moveToMessage`, called by the route).
      const files = MessagePart.array()
        .parse(target.parts)
        .filter((p) => p.type === "file_ref");
      return this.append(conversationId, {
        role: "user",
        parts: [{ type: "text", text }, ...files],
        replaces: target.id,
      });
    })();
  }

  /**
   * "다시 생성": replaces an active assistant message with a pending one that the runtime pipeline (#12) fills.
   */
  regenerate(conversationId: string, messageId: string, afterCut?: () => void): MessageRow | undefined {
    return this.db.$client.transaction(() => {
      const conv = this.get(conversationId);
      const target = this.message(conversationId, messageId);
      if (!conv || !target || !target.active || target.role !== "assistant") return undefined;
      // Something said after it, maybe not on the asking screen yet (#600: written in another window, a list not read):
      // it would be cut off. A divider is nothing said.
      if (this.saidAfter(conversationId, target.seq)) throw new LaterMessageError();
      this.truncateFrom(conv, target);
      afterCut?.();
      return this.append(conversationId, {
        role: "assistant",
        parts: [],
        status: "pending",
        runtime: target.runtime,
        model: target.model,
        effort: target.effort,
        connectionId: target.connectionId,
        replaces: target.id,
      });
    })();
  }

  // ---- runtime sessions (used by #12 / #45) ----

  /**
   * Records a runtime session and what it has seen: `conversationRevision` is the revision the runtime actually
   * reflects, `lastMessageId` the last message it saw (an active message of this conversation, or null).
   * A session that saw an older revision is refused — it must never look current to #45.
   */
  saveSession(s: {
    conversationId: string;
    runtime: string;
    connectionId?: string | null;
    externalSessionId: string;
    lastMessageId: string | null;
    conversationRevision: number;
    /** Fingerprint of the instructions the session started with (#20). */
    instructionsHash?: string | null;
    /** The 내 지침 versions it started with (#144, `docVersionsKey`). */
    docVersions?: string | null;
    /** The model it answers with (#45). */
    model?: string | null;
    /** The summary its context started from (#45). */
    summaryId?: string | null;
    /** Its context was cut to fit (#45): never resumed. */
    trimmed?: boolean;
    /**
     * Runs inside the same transaction, right after the row is written (#144: the 내 지침 stale check). A throw rolls
     * the row back: no row is ever left without its check.
     */
    inTransaction?: (row: SessionRow) => void;
  }): SessionRow {
    return this.db.$client.transaction(() => {
      const row = this.insertSession(s);
      s.inTransaction?.(row);
      return row;
    })();
  }

  private insertSession(s: Parameters<ConversationStore["saveSession"]>[0]): SessionRow {
    const conv = this.get(s.conversationId);
    if (!conv) throw new Error("conversation not found");
    if (s.conversationRevision !== conv.revision) throw new Error("session reflects an older revision");
    this.assertCheckpoint(s.conversationId, s.lastMessageId);
    const t = this.now();
    const row: SessionRow = {
      id: crypto.randomUUID(),
      conversationId: s.conversationId,
      runtime: s.runtime,
      connectionId: s.connectionId ?? null,
      externalSessionId: s.externalSessionId,
      lastMessageId: s.lastMessageId,
      conversationRevision: s.conversationRevision,
      instructionsHash: s.instructionsHash ?? null,
      model: s.model ?? null,
      summaryId: s.summaryId ?? null,
      trimmed: s.trimmed ?? false,
      invalidated: false,
      docVersions: s.docVersions ?? null,
      createdAt: t,
      updatedAt: t,
    };
    this.db.insert(runtimeSessions).values(row).run();
    return row;
  }

  /** Valid sessions only (not invalidated by a rewrite). */
  sessions(conversationId: string): SessionRow[] {
    return this.db
      .select()
      .from(runtimeSessions)
      .where(and(eq(runtimeSessions.conversationId, conversationId), eq(runtimeSessions.invalidated, false)))
      .orderBy(asc(runtimeSessions.createdAt))
      .all();
  }

  private assertCheckpoint(conversationId: string, messageId: string | null): void {
    if (messageId === null) return;
    const m = this.message(conversationId, messageId);
    if (!m || !m.active) throw new Error("checkpoint must be an active message of this conversation");
  }

  /**
   * Moves a session's checkpoint after a completed turn. Same rules as `saveSession`: the revision the runtime
   * reflects must be current and the message an active one of this conversation — otherwise the session is
   * invalidated instead of being made to look current.
   */
  touchSession(id: string, lastMessageId: string, conversationRevision: number): void {
    const s = this.db.select().from(runtimeSessions).where(eq(runtimeSessions.id, id)).get();
    if (!s) return;
    const conv = this.get(s.conversationId);
    try {
      if (!conv || conversationRevision !== conv.revision) throw new Error("stale");
      this.assertCheckpoint(s.conversationId, lastMessageId);
    } catch {
      this.invalidateSession(id);
      return;
    }
    this.db
      .update(runtimeSessions)
      .set({ lastMessageId, conversationRevision, updatedAt: this.now() })
      .where(eq(runtimeSessions.id, id))
      .run();
  }

  /** The session now answers with `model` (#45: a model-only change through `setModel`). */
  setSessionModel(id: string, model: string): void {
    this.db
      .update(runtimeSessions)
      .set({ model, updatedAt: this.now() })
      .where(eq(runtimeSessions.id, id))
      .run();
  }

  /**
   * Takes a message the server wrote out of the history (kept, like every cut message, with the revision) — the
   * summary divider of a summary that could not be written (#45).
   */
  deactivate(conversationId: string, messageId: string): void {
    const conv = this.get(conversationId);
    if (!conv) return;
    this.db
      .update(messages)
      .set({ active: false, archivedAtRevision: conv.revision })
      .where(and(eq(messages.id, messageId), eq(messages.conversationId, conversationId)))
      .run();
  }

  invalidateSession(id: string): void {
    this.db
      .update(runtimeSessions)
      .set({ invalidated: true, updatedAt: this.now() })
      .where(eq(runtimeSessions.id, id))
      .run();
  }

  invalidateSessions(conversationId: string): void {
    this.db
      .update(runtimeSessions)
      .set({ invalidated: true, updatedAt: this.now() })
      .where(eq(runtimeSessions.conversationId, conversationId))
      .run();
  }
}
