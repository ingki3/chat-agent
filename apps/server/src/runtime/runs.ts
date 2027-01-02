import crypto from "node:crypto";
import { sentWithActive } from "../files/store.js";
import { EventEmitter } from "node:events";
import { and, asc, desc, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import {
  MEMORY_TRIMMED_CODE,
  MEMORY_TRIMMED_TEXT,
  placeTablePart,
  redactSecrets,
  SEND_TAG_PREFIX,
  utf8Bytes,
  type CitationEntry,
  type CitationNotePart,
  type FileFigure,
  type FinanceNotePart,
  StreamEvent,
  TableData,
  type MessagePart,
  INTERNAL_PART_TYPES,
  publicParts,
  type PublicPart,
  type Run,
  type RunChoice,
  type RuntimeId,
} from "@agentlee/shared";
import type { RunSettings, RunSettingsInput } from "../connections/access.js";
import { RUNTIME_LABEL } from "../connections/store.js";
import {
  messageShell,
  replayableUpdates,
  settingsOf,
  type ConversationStore,
  type MessageRow,
  type SessionRow,
  sessionCutoff,
} from "../conversations/store.js";
import type { StartSettings } from "../users/defaults.js";
import type { Db } from "../db/client.js";
import { runEvents, runs, users } from "../db/schema.js";
import type { AppEvents } from "../events.js";
import { McpTokens } from "../isolation/tokens.js";
import type { PlaceLists } from "../places/lists.js";
import {
  RuntimeFailure,
  SessionGoneError,
  type ContextReferences,
  type RuntimeAdapter,
  type RuntimeRegistry,
  type RuntimeSession,
  type RuntimeTurn,
  type StartContext,
  type UsageReport,
  usageReport,
} from "./adapter.js";
import type { UsageAttempt, UsagePurpose } from "../usage/store.js";
import { logEvent, type EventLogger } from "../logging.js";
import {
  knownSecrets,
  scrubEventSequence,
  scrubKnown,
  scrubKnownDeep,
  scrubParts,
  StreamScrubber,
} from "../secrets/known.js";
import { SECRET_BLOCKED, storedJson } from "../secrets/serialized.js";
import {
  isPlaceList,
  isPlaceSlot,
  judgedUpdatePart,
  newPlaceScan,
  placesStored,
  placeUpdateAsStored,
  type PlaceScan,
} from "../conversations/place-lists.js";
import { EVENT_RETENTION_MS } from "./retention.js";
import { classifyError, runFailureCategory, type ErrorLog } from "../observability/errors.js";
import { registerToolNames, toolLabel } from "../observability/policy.js";
import { OUR_TOOL_PREFIX } from "./lockdown.js";
import { callShown, kindIn, readRecorded, takeCall } from "../artifacts/shown.js";
import {
  assembleInstructions,
  youthGuideline,
  defaultTemplates,
  type AssembledInstructions,
  type Templates,
} from "../instructions/assemble.js";
import { docBudgetBytes, docVersionsKey, EMPTY_DOCS, fitMaterial, type DocSet } from "../memory/inject.js";
import { financeNote } from "../finance/checker.js";
import { citationNote, ownsNumbers, type CitationCarry } from "../citations/checker.js";
import { CitationStore } from "../citations/store.js";
import { ArtifactStore } from "../artifacts/store.js";
import { FINANCE_CHART_TOOL } from "@agentlee/mcp-tools/finance";
import { SummaryStore } from "../conversations/summaries.js";
import { askNext, wantsNext, type NextAbout } from "../conversations/next.js";
import { askTitle, wantsTitle } from "../conversations/title.js";
import { MEETING_NOTE_MAX } from "../meetings/live.js";
import {
  attachmentLines,
  citedSourceIds,
  citedSources,
  contextHistory,
  contextWindowOf,
  DEFAULT_CONTEXT_OPTIONS,
  messagesToFold,
  messageText,
  needsSummary,
  overflows,
  REFERENCE_LIMIT,
  SUMMARY_DIVIDER,
  SUMMARY_INSTRUCTIONS,
  SUMMARY_REQUEST,
  trimToFit,
  type ContextOptions,
  type SummaryRef,
} from "./context.js";

export type RunRow = typeof runs.$inferSelect;

/**
 * What the context keeps for a meeting turn's note (#273 stage ③): its largest size in characters that weigh the most
 * (a Hangul syllable: three UTF-8 bytes) — the note is made only right before the turn.
 */
const MEETING_NOTE_RESERVE = "가".repeat(MEETING_NOTE_MAX);

/**
 * Our MCP server's tools are trusted names for the log and the recent-error list (#46): registered bare and as
 * runtimes report them (`mcp__agentlee__<name>`). Returns the list unchanged.
 */
function trustOurTools(names: string[]): string[] {
  registerToolNames(names.flatMap((n) => [n, `${OUR_TOOL_PREFIX}${n}`]));
  return names;
}
/** In-memory state of a run that is being executed by this process. */
type Live = {
  conversationId: string;
  /** The run's runtime connection (#17), if any. */
  connectionId: string | null;
  /**
   * Given to the adapter as `StartContext.signal`: stopping the connection (disconnect, new key) aborts opening the
   * session, so the adapter kills its process instead of carrying on into the removed folder (#17).
   */
  abort: AbortController;
  /** Settles when `execute` has returned (the session open, if any, has settled too). */
  done: Promise<void>;
  emitter: EventEmitter;
  session?: RuntimeSession;
  /** The turn being run — the reply's, or the summary's before it (#45): an interrupt stops either. */
  turn?: RuntimeTurn | undefined;
  /** The reply so far (internal parts included) — saved when the run ends, however it ends. */
  parts: MessagePart[];
  /**
   * #362 round 5 (design v4 2.2 ③): each place list of the reply as it was made (by its index in `parts`) — `parts`
   * holds it as last committed, which may hide it (its neighbours so far); the reply as it ends is judged from these.
   */
  placeRaw: Map<number, MessagePart>;
  /**
   * #362 design v4 2.2 ④: every index of `parts` a place list record was put at — a list (③ too) or the `[숨김]` part of
   * one masked when made. While there is one, each save of the reply is the judgement's commit (`commitPlaces`).
   */
  placeSlots: Set<number>;
  /** #362 design v5 2.4: what each of `placeSlots` was last streamed as (its JSON text). */
  placeSent: Map<number, string>;
  /** #362 design v5 2.4: the judgement's scans, from one save of the reply to the next. */
  placeScan: PlaceScan;
  /** #362 round 5: the public indices of the reply whose place list update was stored (a replay can send it). */
  placeEvents: Set<number>;
  interruptRequested: boolean;
  /** Ended (finished, force-stopped or its conversation deleted): later runtime events are ignored. */
  settled: boolean;
  graceTimer?: NodeJS.Timeout;
  /** Set once the session is being closed, so it is closed exactly once whoever ends the run. */
  closing?: Promise<void>;
  /** The adapter's own close, however long it takes (`closing` stops waiting after a while). */
  closed?: Promise<void>;
  /**
   * When the processes of the run's other sessions (a summary's, one opened after a delete) have really exited
   * (`RuntimeSession.exited`, #54): the conversation is quiet only then.
   */
  exits: Promise<void>[];
  /**
   * The run's current attempt (#44): 0 before the first one. An attempt is one session open + the turn sent on it
   * for this reply. The run manager opens one per run today; a retry or a runtime/model fallback inside the same
   * run (#19) must call `nextAttempt` before it opens its session, so its usage gets a row of its own. Reconnects
   * of the browser's stream are not attempts (nothing is sent to the runtime).
   */
  attempt: number;
  /** What the run's usage is recorded as (#44): `chat`, or `schedule` for scheduled runs (#33). */
  purpose: UsagePurpose;
  /** A narrower skill scope (#56: a schedule's selection) for the tool list and the MCP token; absent = the user's. */
  skills?: readonly string[] | undefined;
  /** The last usage report of each attempt (last one wins, see `UsageReport`) — the log record's totals (#46). */
  usage: Map<number, UsageReport>;
  /** Open tool calls: name and start time, for the tool's duration. */
  tools: Map<string, { name: string; startedAt: number }>;
  /** What made the run fail, for the log (class name and code only are ever written). */
  failure?: unknown;
  /** What the provider said about a usage limit this run hit (#19). */
  limitInfo?: { resetsAt?: number; retryAfterMs?: number; modelFamily?: string };
  /**
   * Known-secret scrubbers of the text and reasoning streams (review round 23): what may still turn into a secret
   * with the next chunk is held back here, and goes out (scrubbed) at the next tool event or when the run ends.
   */
  scrub: { text: StreamScrubber; reasoning: StreamScrubber };
  /**
   * What `begin` decided about the summary (#45): a new one is due (its divider was written, `dividerId`). Absent
   * when the run was begun without a divider point (then `execute` decides on its own, without a divider).
   */
  summaryPlan?: { summarize: boolean; dividerId?: string | undefined };
};

/** The context a run's fresh session would get (#45): the summary, the messages after it, and the full history. */
type RunContext = {
  /** Active messages before the turn's input, in order — what the session's checkpoint refers to. */
  history: MessageRow[];
  summary: (SummaryRef & { id: string }) | null;
  /** What the fresh session gets as messages: those after the summary (or the newest that fit, see trimToFit). */
  messages: MessageRow[];
  /**
   * `messages` were cut to fit (#45, review #106): only a fresh session may get this context, and that session is
   * never resumed (it does not hold the history a full context would).
   */
  trimmed: boolean;
  /** The turn's own user message (its attachments are the conversation's too). */
  inputMessageId: string | null;
};

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

/** What `runs.idempotency_key` holds: the client's key hashed (it is only ever compared). */
export const idempotencyHash = (key: string) =>
  "sha256:" + crypto.createHash("sha256").update(key, "utf8").digest("hex");

/** #308: a send's tag in its owner's message list, from the stored hash (`sendTagOfKey` of the key, shared). */
export const sendTagOfHash = (stored: string) => sha256(SEND_TAG_PREFIX + stored).slice(0, 32);

/**
 * What a runtime is handed, scrubbed again right before it is handed over (round 24): the history and prompt were
 * built before awaits (the MCP endpoint, a resume attempt) during which a secret may have been registered.
 */
function rescrub(ctx: StartContext): StartContext {
  ctx.history = ctx.history.map((m) => ({ ...m, parts: scrubParts(m.parts) }));
  ctx.systemPrompt = scrubKnown(ctx.systemPrompt);
  if (ctx.summary) ctx.summary = { ...ctx.summary, text: scrubKnown(ctx.summary.text) };
  if (ctx.references) ctx.references = scrubKnownDeep(ctx.references);
  return ctx;
}

/** Appends text to the reply; returns the index among the *public* parts (what the message API shows). */
/**
 * Text parts the server put into the answer on its own (a place list shown as its mask, #362 C15): the model's next
 * words never join one — they start a part of their own, as when storage replaces a part with the mask.
 */
const standalone = new WeakSet<MessagePart>();

function appendText(parts: MessagePart[], type: "text" | "reasoning", text: string): number {
  const last = parts.at(-1);
  if (last && last.type === type && !standalone.has(last)) last.text += text;
  else parts.push({ type, text });
  return parts.filter((p) => p.type !== "reasoning").length - 1;
}

/**
 * Closes the run's session once — later calls share the first close — and resolves after at most `ms`.
 * The adapter's close() is called inside a promise, so even a synchronous throw cannot escape (e.g. from the
 * interrupt grace timer, where it would be an uncaught exception).
 */
function closeSession(live: Live, ms = 2000): Promise<void> {
  const session = live.session;
  if (!session) return Promise.resolve();
  live.closing ??= new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref();
    live.closed = Promise.resolve()
      .then(() => session.close())
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
        resolve();
      });
  });
  return live.closing;
}

/** Asks the runtime to stop without waiting for it (an adapter's interrupt may never return). */
function fireInterrupt(live: Live): void {
  try {
    void live.turn?.interrupt().catch(() => {});
  } catch {
    // synchronous throw from the adapter: the grace timer / settle path ends the run anyway
  }
}

/** Starts the run's next attempt (#44) and returns its number. */
function nextAttempt(live: Live): number {
  return ++live.attempt;
}

/** The run's totals over its attempts, for the log record: each attempt's last report. */
function usageTotals(live: Live): { inputTokens: number; outputTokens: number; costUsd?: number } {
  let inputTokens = 0;
  let outputTokens = 0;
  let costUsd: number | undefined;
  for (const u of live.usage.values()) {
    inputTokens += u.inputTokens ?? 0;
    outputTokens += u.outputTokens ?? 0;
    if (u.costUsd !== undefined) costUsd = (costUsd ?? 0) + u.costUsd;
  }
  return { inputTokens, outputTokens, ...(costUsd === undefined ? {} : { costUsd }) };
}

export { EVENT_RETENTION_MS };
/** A run's outcome as its answer's status. */
const MESSAGE_STATUS = { done: "complete", interrupted: "stopped", failed: "error" } as const;
/** `docVersionsKey` of no documents: what a session from before #144 (no recorded versions) counts as. */
const NO_DOCS = "{}";
export const DEFAULT_RUNTIME: RuntimeId = "claude-code";

export class ShuttingDownError extends Error {
  constructor() {
    super("the server is shutting down");
  }
}

/** The run ended while its session was being opened; nothing more to do. */
class RunEndedError extends Error {}

/** A run asked for by someone who does not own the conversation (#29: shared viewers are read-only). */
export class NotConversationOwnerError extends Error {}
export class RunBusyError extends Error {
  constructor() {
    super("a run is already in progress for this conversation");
  }
}
export class IdempotencyConflictError extends Error {
  constructor() {
    super("idempotency key already used for another request");
  }
}

export function toRun(r: RunRow): Run {
  return {
    id: r.id,
    conversationId: r.conversationId,
    assistantMessageId: r.assistantMessageId,
    status: r.status,
    errorCode: r.errorCode ?? null,
    runtime: r.runtime,
    model: r.model,
    effort: r.effort ?? null,
    connectionId: r.connectionId ?? null,
    createdAt: r.createdAt,
    endedAt: r.endedAt ?? null,
  };
}

/** Messages the browser sees for a failure — never the runtime's own error text (may hold user data). */
const FAILURE_TEXT: Record<string, string> = {
  no_runtime: "쓸 수 있는 런타임이 없어요 — 관리자에게 문의하세요.",
  runtime_error: "응답 중 오류가 났어요. 다시 시도해 주세요.",
  server_restart: "서버 재시작으로 중단됐어요. 다시 생성해 주세요.",
  usage_limit: "사용 한도에 도달했어요.",
  runtime_auth: "런타임 로그인이 만료됐거나 키가 맞지 않아요 — 관리자에게 문의하세요.",
  no_connection:
    "이 런타임을 쓸 수 있는 연결이 없어요 — 설정 → 내 런타임 연결에서 연결하거나 관리자에게 문의하세요.",
  runtime_policy: "런타임이 허용된 범위를 벗어나 실행을 멈췄어요.",
  context_too_large: "메시지가 너무 길어서 이 모델에 보낼 수 없어요. 나눠서 보내 주세요.",
};

/** A runtime session as its runtime keeps it on disk (#54): in the folder of its connection and user. */
export type SessionRef = {
  conversationId: string;
  runtime: string;
  connectionId: string | null;
  userId: string;
  externalSessionId: string;
};

export type RunManagerOptions = {
  now?: () => number;
  /**
   * A session closed for good whose on-disk state no conversation row remembers (#54, conversations/purge.ts): a
   * conversation summary's one-off session, or one that finished opening after its conversation was deleted (its row
   * could not be saved, so the delete did not see it). Its state is to be forgotten.
   */
  forgetSession?: (ref: SessionRef) => void;
  /** How often partial replies are written to the message row while streaming. */
  flushMs?: number;
  /** After interrupt(), how long the runtime gets to stop before the run is ended without it. */
  interruptGraceMs?: number;
  /**
   * Instruction templates (#20). Default: the repository's `apps/server/instructions/`, read at construction so a
   * broken template stops the server at startup, not on the first run.
   */
  instructions?: Templates;
  /**
   * Our MCP server (#43). Without it, runtimes get no tools. `toolNames()` is everything it offers (for the log),
   * `toolNamesFor(user)` what one user's run gets (FR-1.6, #21).
   */
  mcp?: {
    endpoint(): Promise<{ url: string }>;
    toolNames(): string[];
    /**
     * `skills`: the run's narrower skill scope (#56), if any. `conversationId`: the run's conversation — a meeting's
     * own tool is listed only in its owner's meeting conversation (#273 stage ③).
     */
    toolNamesFor(userId: string, skills?: readonly string[], conversationId?: string): string[];
  };
  /** Token store shared with the MCP server. Default: a private one (then no MCP server can check its tokens). */
  mcpTokens?: McpTokens;
  /** Structured log (#46): run and tool outcomes with IDs, durations, codes and cost — never content. */
  log?: EventLogger;
  /** Recent errors for the admin screen (#46). */
  errors?: ErrorLog;
  /**
   * Usage storage (#44): every usage event is written at once — keyed on (run, attempt), the last report of an
   * attempt wins — so a run that is stopped or fails keeps what its runtime reported until then.
   */
  usage?: { record(a: UsageAttempt, u: UsageReport): void };
  /**
   * Runtime connections (#17). `resolve` checks the run's runtime, model, effort and connection (throws
   * `RunAccessDenied` → 403, inside the begin transaction so nothing is created) and picks the connection;
   * `runFailed` reacts to a failed run on a connection (expiry, limits) with notices for the stream.
   * Without it every model of the adapter is allowed and no connection is chosen (tests of the run manager alone).
   */
  connections?: {
    resolve(input: RunSettingsInput): RunSettings;
    runFailed(
      run: RunRow,
      code: string,
      info?: { resetsAt?: number; retryAfterMs?: number; modelFamily?: string },
    ): StreamEvent[];
    runSucceeded?(run: RunRow): void;
    /** Until when the model is at a known usage limit on the connection, or null. */
    limitedUntil?(connectionId: string, model: string): number | null;
  };
  /**
   * Start settings of a conversation that has none yet (#19, FR-12.6): the user's defaults with the fallback order.
   * Without it such a conversation answers as before #19 (the reply's or last runtime, the first allowed model).
   */
  startSettings?: (userId: string) => StartSettings | null;
  /** The context builder's limits (#45): summary ratio, recent messages kept, reserve. Default DEFAULT_CONTEXT_OPTIONS. */
  context?: Partial<ContextOptions>;
  /**
   * Files the run made with `doc_create` (#49): those linked to its reply message (files/store.ts `generatedOf`).
   * Each gets a download chip (`file_ref`) under the reply when the run ends.
   */
  generatedFiles?: (
    conversationId: string,
    messageId: string,
  ) => { id: string; name: string; figure?: FileFigure | undefined }[];
  /**
   * The place list a run chose (#362, #429, the MCP service's `placeLists`): it becomes a `table` part
   * of the answer once (`take`), at the tool's end or when the answer ends; a run's lists go when it ends.
   */
  placeLists?: Pick<PlaceLists, "take" | "release">;
  /** The conversation's uploaded files for a fresh session's context (#45), from the file store (#22). */
  contextFiles?: (
    conversationId: string,
  ) => (ContextReferences["files"][number] & { messageId: string | null })[];
  /**
   * The conversation's sources (#53), by id: whether `cite` can check a passage against the stored text. A cited
   * source the conversation does not have is not referenced. Without it no source is referenced.
   */
  /** Whether each of `ids` (sources the history cites) is this conversation's and has text. */
  contextSources?: (conversationId: string, ids: readonly string[]) => ReadonlyMap<string, { text: boolean }>;
  /**
   * An earlier answer's file citation checked again for a follow-up that writes its number again (#186,
   * `FileTools.recheck`). Without it file citations are not carried over (they stay `unknown_source`).
   */
  fileRecheck?: CitationCarry["recheckFile"];
  /**
   * 회의록 모드 (#273 stage ③, review R2): the note a meeting conversation's turn ends with — its state and newest
   * lines, built from the masked transcript right before the turn goes (undefined: not readable by this run, no note).
   * Never stored with the messages; the context keeps `MEETING_NOTE_MAX` for it.
   */
  meetingNote?: (r: {
    userId: string;
    conversationId: string;
    runId: string;
    skills?: readonly string[] | undefined;
  }) => string | undefined;
  /**
   * 내 지침 (#144, docs/memory-spec.md §2): the documents a new session of this user gets — AGENT in the system
   * instructions, SOUL / USER / MEMORY in the user material box. Without it no documents go in.
   */
  memory?: { docSet(userId: string): DocSet };
  /**
   * A fresh session's row is being saved (#144), inside its transaction: the deletion linkage checks whether a document
   * version it started with has lost items since it was read (the session was still opening) — then it is forgotten
   * after the turn. A throw rolls the row back (the session is then forgotten as an orphan).
   */
  sessionSaved?: (row: SessionRow) => void;
};

/** What a run's fresh session is told before its first turn (#20, #144), built once per run. */
type RunInstructions = {
  tools: string[];
  mcp: RunManagerOptions["mcp"];
  instructions: AssembledInstructions;
  /** The 내 지침 versions it was built from (`docVersionsKey`): recorded with the session, part of its resume check. */
  docsKey: string;
  /** Items left out to stay within the documents' budget (spec §2). */
  dropped: { user: number; memory: number };
  /** Tokens (UTF-8 bytes, an upper bound) the documents add — taken off #45's summary budget first. */
  docTokens: number;
};

/**
 * Run manager (#12): one run at a time per conversation, persisted status and events, replay for reconnects,
 * interrupt, and recovery after a restart. Runs are independent of HTTP requests — a browser that goes away
 * does not stop the run; reopening the stream replays what was missed (`Last-Event-ID`).
 */
export class RunManager {
  private readonly live = new Map<string, Live>();
  /**
   * Runtime sessions per connection (#17), by their whole lifetime — opening, running, closing — not only while
   * the run is live: a run that was ended (e.g. after the interrupt grace period) while its session was still
   * opening stays here until that open has failed or the session has closed. `stopConnection` aborts and awaits all
   * of them before the connection's folder may go.
   */
  private readonly sessionsByConnection = new Map<
    string,
    Set<{ abort: AbortController; work: Promise<void> }>
  >();
  /** The same lifetimes per conversation (#54): a deleted conversation's sessions are forgotten once these are over. */
  private readonly workByConversation = new Map<string, Set<Promise<void>>>();
  /**
   * What is written beside the chat in a session of its own — titles (#557), suggestions of what to do next (#668,
   * `next`: for which answer): they may outlive their run, so whatever stops a run's session stops them here.
   */
  private readonly asides = new Set<{
    conversationId: string;
    userId: string;
    connectionId: string | null;
    next: { messageId: string; items: Promise<string[]> } | null;
    abort: AbortController;
    work: Promise<unknown>;
  }>();
  /** MCP call tokens: one per run, revoked when the run ends (#42). */
  readonly mcpTokens: McpTokens;
  /** Set by shutdown(): no new run may start after that. */
  private stopping = false;
  private readonly now: () => number;
  private readonly flushMs: number;
  private readonly templates: Templates;
  /** Citations the `cite` tool registered (#25): the citation note at the end of a run is built from them. */
  private readonly citations: CitationStore;
  /** Artifacts (#28): a reply gets a card (`artifact_ref`) for each artifact its run made or changed. */
  private readonly artifacts: ArtifactStore;
  /** Conversation summaries (#45). */
  readonly summaries: SummaryStore;
  private readonly contextOpts: ContextOptions;

  constructor(
    private readonly db: Db,
    private readonly conversations: ConversationStore,
    private readonly registry: RuntimeRegistry,
    events: AppEvents,
    private readonly opts: RunManagerOptions = {},
  ) {
    this.now = opts.now ?? Date.now;
    this.flushMs = opts.flushMs ?? 500;
    this.mcpTokens = opts.mcpTokens ?? new McpTokens();
    this.templates = opts.instructions ?? defaultTemplates();
    // Rows from before keys were hashed (round 27): hashed once, in place.
    for (const r of db.$client
      .prepare(
        "select id, idempotency_key as k from runs where idempotency_key is not null and idempotency_key not like 'sha256:%'",
      )
      .all() as { id: string; k: string }[])
      db.$client.prepare("update runs set idempotency_key = ? where id = ?").run(idempotencyHash(r.k), r.id);
    this.citations = new CitationStore(db);
    this.artifacts = new ArtifactStore(db);
    this.summaries = new SummaryStore(db, this.now);
    this.contextOpts = { ...DEFAULT_CONTEXT_OPTIONS, ...opts.context };
    if (opts.mcp) trustOurTools(opts.mcp.toolNames());
    // Deleting a conversation (its runs cascade) stops what is running there first.
    conversations.onDelete((conversationId) => {
      for (const [id, live] of this.live) if (live.conversationId === conversationId) this.drop(id, live);
      this.stopAsides((t) => t.conversationId === conversationId);
    });
    // A deactivated user's runs stop (their streams are closed by watchAccess).
    events.on("user-access-changed", (e) => {
      if (e.reason !== "deactivated") return;
      for (const r of this.db
        .select()
        .from(runs)
        .where(and(eq(runs.userId, e.userId), inArray(runs.status, ["queued", "running"])))
        .all())
        void this.interrupt(r.id);
      this.stopAsides((t) => t.userId === e.userId);
    });
  }

  /** Stops what is written beside the chat that matches; settles once their sessions are over (#557). */
  private stopAsides(
    match: (t: { conversationId: string; userId: string; connectionId: string | null }) => boolean,
  ) {
    const mine = [...this.asides].filter(match);
    for (const t of mine) t.abort.abort();
    return Promise.all(mine.map((t) => t.work));
  }

  /** The conversation has its next message: suggestions being written for the one before stop (#668) — titles go on. */
  stopNext(conversationId: string): void {
    for (const t of this.asides) if (t.next && t.conversationId === conversationId) t.abort.abort();
  }

  /**
   * Work beside the chat, in a session of its own on `run`'s connection. Never breaks, delays or fails anything: all of
   * it, from whether to ask on, is in this one chain, and whatever goes wrong its result is undefined.
   */
  private beside<T>(
    run: RunRow,
    nextFor: string | null,
    ask: (signal: AbortSignal, deps: Parameters<typeof askTitle>[1]) => T | Promise<T>,
  ): Promise<T | undefined> {
    const abort = new AbortController();
    let closed: Promise<void> = Promise.resolve();
    const result = Promise.resolve()
      .then(() =>
        ask(abort.signal, {
          mcpTokens: this.mcpTokens,
          usage: this.opts.usage,
          forgetSession: this.opts.forgetSession,
          log: this.opts.log,
          track: (p) => (closed = p.catch(() => {})),
        }),
      )
      // Stopped after it was written, its session still closing: none all the same.
      .then((r) => (abort.signal.aborted ? undefined : r))
      .catch(() => undefined);
    const entry = {
      conversationId: run.conversationId,
      userId: run.userId,
      connectionId: run.connectionId,
      next: nextFor
        ? { messageId: nextFor, items: result.then((r) => (r as string[] | undefined) ?? []) }
        : null,
      abort,
      work: Promise.resolve() as Promise<unknown>,
    };
    entry.work = result.then(() => closed).finally(() => this.asides.delete(entry));
    this.asides.add(entry);
    return result;
  }

  /**
   * A title from the conversation's first question (#557, FR-2.2), beside the answer: a session of its own with the
   * summary's model on the run's connection. Not made → the title stays.
   */
  private writeTitle(run: RunRow, live: Live, question: string): void {
    void this.beside(run, null, async (signal, deps) => {
      // Looked at now, not when the run began: a stop asked for or a name given before the answer began wins.
      const conv = this.conversations.get(run.conversationId);
      if (live.interruptRequested || conv?.kind !== "normal" || conv.titleSource !== "auto") return;
      // Only the conversation's first question, as it is first sent.
      if (run.userMessageId !== this.conversations.firstUserMessageId(run.conversationId)) return;
      if (!wantsTitle(question)) return;
      const adapter = this.registry.get(run.runtime as RuntimeId)!;
      const title = await askTitle(
        {
          ...this.stepOf(run, adapter, `title:${run.id}`, signal),
          ...this.summaryModel(run, adapter),
          question,
        },
        deps,
      );
      if (title && !signal.aborted)
        this.conversations.setAutoTitle(run.conversationId, run.userMessageId!, title);
    });
  }

  private stepOf(run: RunRow, adapter: RuntimeAdapter, stepId: string, signal: AbortSignal) {
    return {
      stepId,
      userId: run.userId,
      conversationId: run.conversationId,
      adapter,
      connectionId: run.connectionId,
      connectionVersion: run.connectionVersion,
      signal,
    };
  }

  /**
   * 이어서 할 일 (#668): what the user could ask for after this answer — never stored, and none whenever anything is in
   * the way (the answer is not the last said, a run is going, nothing cheap may be used, a failure, 15 s). Asked for
   * twice at once, written once.
   */
  async nextSteps(conversationId: string, messageId: string): Promise<string[]> {
    const about = this.nextAbout(conversationId, messageId);
    if (!about) return [];
    const going = [...this.asides].find((t) => t.next?.messageId === messageId && !t.abort.signal.aborted);
    // (The next thing said meanwhile stops it: none.)
    return going?.next?.items ?? this.writeNext(about.run, about);
  }

  private async writeNext(run: RunRow, about: NextAbout): Promise<string[]> {
    const items = await this.beside(run, run.assistantMessageId, async (signal, deps) => {
      const adapter = this.registry.get(run.runtime as RuntimeId);
      // The cheap model only, as this user may use it now: never the answer's own instead.
      const model = adapter && this.cheapModel(run, adapter);
      if (!model) return [];
      // Nor while it is known to be at its limit (a title or a summary is asked for all the same).
      const { connectionId } = run;
      if (connectionId && (this.opts.connections?.limitedUntil?.(connectionId, model.model) ?? null) !== null)
        return [];
      const user = this.db.select({ youth: users.youth }).from(users).where(eq(users.id, run.userId)).get();
      const rules = youthGuideline({ youth: user?.youth === true }, this.templates).map((t) => t.body);
      // A step of its own every time: each is a usage record.
      const step = this.stepOf(run, adapter, `next:${crypto.randomUUID()}`, signal);
      return askNext({ ...step, ...model, about, rules: rules[0] }, deps);
    });
    return items ?? [];
  }

  /** The answer to suggest something after, as things are now; undefined: nothing is asked. */
  private nextAbout(conversationId: string, messageId: string): (NextAbout & { run: RunRow }) | undefined {
    const kind = this.conversations.get(conversationId)?.kind;
    if (this.stopping || (kind !== "normal" && kind !== "fork") || this.active(conversationId))
      return undefined;
    const said = this.conversations
      .messages(conversationId, { limit: 20 })
      .filter((m) => m.role !== "system");
    const last = said.at(-1);
    if (last?.id !== messageId || last.role !== "assistant" || last.status !== "complete") return undefined;
    const answer = last.parts as MessagePart[];
    const run = this.db
      .select()
      .from(runs)
      .where(eq(runs.assistantMessageId, messageId))
      .orderBy(desc(runs.createdAt))
      .get();
    if (run?.status !== "done" || !wantsNext(answer)) return undefined;
    const asked = said.flatMap((m) => (m.role === "user" ? [m.parts as MessagePart[]] : []));
    return { run, answer, asked: asked.slice(-3) };
  }

  get(id: string): RunRow | undefined {
    return this.db.select().from(runs).where(eq(runs.id, id)).get();
  }

  active(conversationId: string): RunRow | undefined {
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.conversationId, conversationId), inArray(runs.status, ["queued", "running"])))
      .get();
  }

  /**
   * #308: the send tag of each of these user messages that a keyed send wrote (its run's stored key hash, hashed
   * again) — for the owner's message list only, so a list read that comes before the send's answer is matched.
   */
  sendTags(conversationId: string, userMessageIds: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    if (!userMessageIds.length) return out;
    const rows = this.db
      .select({ userMessageId: runs.userMessageId, key: runs.idempotencyKey })
      .from(runs)
      .where(
        and(
          eq(runs.conversationId, conversationId),
          inArray(runs.userMessageId, [...userMessageIds]),
          isNotNull(runs.idempotencyKey),
        ),
      )
      .all();
    for (const r of rows) if (r.userMessageId && r.key) out.set(r.userMessageId, sendTagOfHash(r.key));
    return out;
  }

  /** The run started with this idempotency key (stored as its SHA-256 only, round 27: the key is client text). */
  byIdempotencyKey(userId: string, key: string): RunRow | undefined {
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.userId, userId), eq(runs.idempotencyKey, idempotencyHash(key))))
      .get();
  }

  /** Marks runs left over from a previous process as failed. Call once at startup, before serving. */
  recover(): number {
    const stale = this.db
      .select()
      .from(runs)
      .where(inArray(runs.status, ["queued", "running"]))
      .all();
    for (const r of stale) this.failLeft(r, "server_restart");
    return stale.length;
  }

  /** Fails a run no process executes any more; the partial answer stored so far is kept. */
  private failLeft(r: RunRow, code: string): void {
    // The partial answer kept from before the restart gets its source note (#185: finance #30, citations #25) too.
    const msg = this.conversations.messageById(r.assistantMessageId);
    if (msg) {
      // Scrubbed again: a secret registered since it was stored (updateMessage scrubs too) — a place list by its one
      // judgement (#362 round 4: never a coordinate turned into the mask's text, which its schema refuses), as the
      // answer it now is (round 5: its real updates, its status "error"), committed as the live answer's are (design
      // v5 2.4: the judgement and storage to their common fixed point — from what was stored: a list hidden while it
      // ran stays hidden, its list as made is gone); the run's stored updates follow it.
      const parts = msg.parts as MessagePart[];
      this.attachNoteTo(r, parts);
      const fin = parts.some(isPlaceList)
        ? placesStored(parts, messageShell({ ...msg, status: "error" }), {
            events: () => replayableUpdates(this.db, msg, this.now()),
          })
        : undefined;
      if (fin?.capped) logEvent(this.opts.log, "warn", "places.judge_capped", { runId: r.id });
      if (!fin) this.conversations.updateMessage(msg.id, { parts });
      else if (fin.ok) this.conversations.writeStoredParts(msg.id, fin.value);
      this.storePlaceUpdates(r);
    }
    this.finish(r, "failed", code);
  }

  /**
   * #280: a run still open in storage that this process no longer executes (its end could not be written) is failed
   * now, the way `recover` does. Only for its owner's requests (or the server's own stop) — never from a plain read, so
   * nobody else's request changes it. Never throws: storage may still refuse, then the next such request tries again.
   */
  closeLeft(id: string): void {
    if (this.stopping || this.live.has(id)) return;
    this.noPartEvents = true;
    try {
      const r = this.get(id);
      if (r && r.endedAt === null) this.failLeft(r, "runtime_error");
    } catch (e) {
      logEvent(this.opts.log, "warn", "run.settle_failed", { runId: id, err: e });
    } finally {
      this.noPartEvents = false;
    }
  }

  /**
   * Starts a reply. `prepare` runs inside the same transaction as the busy check and must create the messages
   * (user message if any, then the pending assistant message). Same idempotency key → the existing run.
   */
  begin(input: {
    conversationId: string;
    userId: string;
    idempotencyKey?: string | undefined;
    /** Runtime, model, effort and connection asked for by the request (#17); checked by `opts.connections`. */
    choice?: RunChoice | undefined;
    /** What its usage is recorded as (#44). Default `chat`; scheduled runs (#33) pass `schedule`. */
    purpose?: UsagePurpose | undefined;
    /**
     * Only these skills for this run (#56: a schedule's selection) — its tool list and its MCP token; the user's own
     * permissions still apply. Absent: every skill the user may use.
     */
    skills?: readonly string[] | undefined;
    /** The reply being regenerated (#19): its runtime and model, used only when the conversation has no settings. */
    previous?: { runtime: RuntimeId | null; model: string | null; effort: string | null } | undefined;
    /**
     * Creates the messages; calls `divider` where a switch divider belongs (#19) — before the new user message, or
     * before the regenerated reply. The settings are resolved first, so the divider names who really answers.
     */
    prepare: (divider: () => void) => { user: MessageRow | null; assistant: MessageRow };
    /**
     * The text of the user message about to be written (send, edit), counted in the summary decision at the divider
     * point (#45). A regenerate needs none: its user message is already in the history.
     */
    inputText?: string | undefined;
    /**
     * Called inside the same transaction right after the run's row is written (#273 stage ④: the meeting links its
     * minutes run there — review R2). Throwing rolls everything back: no messages, no run, nothing started.
     */
    onCreated?: ((run: RunRow) => void) | undefined;
  }): { run: RunRow; user: MessageRow | null; assistant: MessageRow; reused: boolean } {
    if (this.stopping) throw new ShuttingDownError();
    // #280: a run whose end could not be written. Before the transaction below, so a refused request does not undo it.
    const left = this.active(input.conversationId);
    if (left?.userId === input.userId) this.closeLeft(left.id);
    const decided: { plan?: NonNullable<Live["summaryPlan"]> } = {};
    const created = this.db.$client
      .transaction(() => {
        if (input.idempotencyKey) {
          const prev = this.byIdempotencyKey(input.userId, input.idempotencyKey);
          if (prev) {
            if (prev.conversationId !== input.conversationId) throw new IdempotencyConflictError();
            return {
              run: prev,
              user: prev.userMessageId ? (this.conversations.messageById(prev.userMessageId) ?? null) : null,
              assistant: this.conversations.messageById(prev.assistantMessageId)!,
              reused: true,
              unusable: undefined,
            };
          }
        }
        if (this.active(input.conversationId)) throw new RunBusyError();
        let conv = this.conversations.get(input.conversationId)!;
        // Only the owner runs anything in a conversation (#29): a shared viewer never, whatever route let them in.
        if (conv.ownerId !== input.userId) throw new NotConversationOwnerError();
        // The conversation's settings (#19) decide the next reply. One that had none (nothing was usable when it was
        // created, or it is older than #19 and never answered) gets its start settings now, fallback included.
        if (!settingsOf(conv) && this.opts.startSettings) {
          const start = this.opts.startSettings(input.userId);
          if (start) {
            this.conversations.setSettings(conv.id, start.settings, {
              fallback: start.fallback,
              ...(start.limitedUntil !== undefined ? { limitedUntil: start.limitedUntil } : {}),
            });
            conv = this.conversations.get(conv.id)!;
          }
        }
        const base = settingsOf(conv);
        // An explicit choice of the request (#17) is for this reply only; otherwise the conversation's settings.
        // Without settings (the run manager alone in tests): the reply's own runtime, then the last one used.
        const choice = input.choice ?? {};
        const runtime =
          choice.runtime ??
          base?.runtime ??
          input.previous?.runtime ??
          (conv.lastRuntime as RuntimeId | null) ??
          DEFAULT_RUNTIME;
        // An explicitly chosen runtime is never swapped for another one.
        const adapter =
          this.registry.get(runtime) ??
          (choice.runtime || base ? undefined : this.registry.get(this.registry.ids()[0]!));
        const models = adapter?.capabilities().models ?? [];
        const current =
          base && base.runtime === adapter?.id
            ? { model: base.model, effort: base.effort }
            : { model: input.previous?.model ?? null, effort: input.previous?.effort ?? null };
        const requested: RunChoice =
          choice.useShared === undefined && base?.useShared && base.runtime === adapter?.id
            ? { ...choice, useShared: true }
            : choice;
        // #17: the user's policy decides (403 for explicit choices it does not allow); throwing rolls back prepare().
        const settings =
          adapter && this.opts.connections
            ? this.opts.connections.resolve({
                userId: input.userId,
                runtime: adapter.id,
                capabilities: adapter.capabilities(),
                requested,
                current,
              })
            : undefined;
        const model = settings?.model ?? models.find((m) => m.id === current.model) ?? models[0];
        const effort = settings
          ? settings.effort
          : ((model && current.model === model.id ? current.effort : null) ?? model?.defaultEffort ?? null);
        const { user, assistant } = input.prepare(() => {
          if (!adapter || !model) return;
          // "앞부분을 요약했어요" where a new summary is due (#45, FR-3.6): decided here, written by `execute`.
          const due = this.summaryDue(
            { conversationId: input.conversationId, userId: input.userId, skills: input.skills },
            adapter,
            model.id,
            input.inputText,
          );
          const plan: NonNullable<Live["summaryPlan"]> = { summarize: due.summarize };
          decided.plan = plan;
          if (due.summarize)
            plan.dividerId = this.conversations.append(input.conversationId, {
              role: "system",
              parts: [{ type: "divider", kind: "summary", label: SUMMARY_DIVIDER }],
            }).id;
          // `── 여기부터 … ──` when this reply is answered by another runtime, model or effort than the last (#19);
          // a switch to another runtime that hands over an existing summary says so (FR-3.5).
          this.conversations.syncSwitchDivider(input.conversationId, {
            runtime: adapter.id,
            model: model.id,
            effort,
            label: [RUNTIME_LABEL[adapter.id] ?? adapter.id, model.label].join(" · "),
            summarized: due.inUse && !due.summarize,
          });
        });
        const run: RunRow = {
          id: crypto.randomUUID(),
          conversationId: input.conversationId,
          userId: input.userId,
          userMessageId: user?.id ?? null,
          assistantMessageId: assistant.id,
          status: "queued",
          errorCode: null,
          runtime: adapter?.id ?? runtime,
          model: model?.id ?? assistant.model ?? "unknown",
          instructions: null,
          effort,
          connectionId: settings?.connectionId ?? null,
          connectionVersion: settings?.connectionVersion ?? null,
          useShared: settings?.useShared ?? false,
          idempotencyKey: input.idempotencyKey ? idempotencyHash(input.idempotencyKey) : null,
          summaryDividerId: decided.plan?.dividerId ?? null,
          nextEventSeq: 1,
          createdAt: this.now(),
          endedAt: null,
        };
        this.db.insert(runs).values(run).run();
        input.onCreated?.(run);
        if (adapter)
          this.conversations.updateMessage(assistant.id, {
            runtime: run.runtime,
            model: run.model,
            effort: run.effort,
            connectionId: run.connectionId,
          });
        const unusable = !adapter
          ? "no_runtime"
          : adapter.capabilities().needsConnection && this.opts.connections && !run.connectionId
            ? "no_connection"
            : undefined;
        return { run, user, assistant, reused: false, unusable };
      })
      .immediate();
    if (!created.reused) this.stopNext(input.conversationId);
    // Nothing to run it with: failed right here, so the conversation is free again at once — after the commit (#280):
    // an end that cannot be written never takes the question with it, and is judged as any other.
    if (created.unusable)
      try {
        this.finish(created.run, "failed", created.unusable);
      } catch (e) {
        logEvent(this.opts.log, "warn", "run.settle_failed", { runId: created.run.id, err: e });
        this.closeLeft(created.run.id);
      }
    const run = this.get(created.run.id)!;
    if (!created.reused && !created.unusable && run.status === "queued") {
      let executed!: () => void;
      this.live.set(run.id, {
        conversationId: run.conversationId,
        connectionId: run.connectionId,
        abort: new AbortController(),
        done: new Promise<void>((r) => (executed = r)),
        emitter: new EventEmitter(),
        parts: [],
        placeRaw: new Map(),
        placeSlots: new Set(),
        placeSent: new Map(),
        placeScan: newPlaceScan(),
        placeEvents: new Set(),
        interruptRequested: false,
        settled: false,
        attempt: 0,
        exits: [],
        purpose: input.purpose ?? "chat",
        ...(input.skills ? { skills: [...input.skills] } : {}),
        usage: new Map(),
        tools: new Map(),
        scrub: { text: new StreamScrubber(), reasoning: new StreamScrubber() },
        ...(decided.plan ? { summaryPlan: decided.plan } : {}),
      });
      const live = this.live.get(run.id)!;
      {
        const set = this.workByConversation.get(run.conversationId) ?? new Set();
        this.workByConversation.set(run.conversationId, set);
        // Over only once every process of the run has really exited (#54) — not when a close stopped waiting for it.
        const work = live.done
          .then(() => closeSession(live))
          .then(() => live.closed)
          .then(() => Promise.all([live.session?.exited?.(), ...live.exits]))
          .then(() => {});
        set.add(work);
        void work.finally(() => {
          set.delete(work);
          if (!set.size && this.workByConversation.get(run.conversationId) === set)
            this.workByConversation.delete(run.conversationId);
        });
      }
      if (run.connectionId) {
        const set = this.sessionsByConnection.get(run.connectionId) ?? new Set();
        this.sessionsByConnection.set(run.connectionId, set);
        // Over when execute has returned (an open still pending has settled) and the session is closed.
        const entry = { abort: live.abort, work: live.done.then(() => closeSession(live)) };
        set.add(entry);
        void entry.work.finally(() => {
          set.delete(entry);
          if (!set.size && this.sessionsByConnection.get(run.connectionId!) === set)
            this.sessionsByConnection.delete(run.connectionId!);
        });
      }
      // Detached from the request: the run outlives the HTTP connection. Nothing may escape as a rejection.
      setImmediate(() => {
        this.execute(run.id)
          .catch(() => this.settle(run.id, "failed", "runtime_error"))
          .finally(executed);
      });
    }
    return { run, user: created.user, assistant: created.assistant, reused: created.reused };
  }

  /**
   * Stops a run; the partial reply is kept as "stopped". Idempotent. A runtime that does not stop within the
   * grace period (or is still opening its session) is not waited for: the run ends without it, and whatever
   * it sends later is ignored — the conversation never stays locked.
   */
  async interrupt(id: string): Promise<RunRow | undefined> {
    const live = this.live.get(id);
    if (live && !live.settled) {
      live.interruptRequested = true;
      // From this moment the runtime may not use our tools any more (#173 review 3): a long tool call in progress
      // (a transcription) sees its token gone and stops — it sends nothing more outside and stores nothing — without
      // waiting for the runtime to stop and the run to settle. A result that comes back later is dropped as after
      // any run's end.
      this.mcpTokens.revokeRun(id);
      live.graceTimer ??= setTimeout(
        () => this.settle(id, "interrupted", null),
        this.opts.interruptGraceMs ?? 3000,
      );
      live.graceTimer.unref();
      // A session still opening can do nothing useful any more: abort it (the adapter kills its process).
      if (!live.session) live.abort.abort();
      // Not awaited: the request returns at once; the grace timer ends the run if the runtime never stops.
      fireInterrupt(live);
    } else if (!live) this.closeLeft(id);
    return this.get(id);
  }

  /**
   * Stops every queued or running run on a connection (it was disconnected or got a new key, #17) and resolves once
   * their runtimes are gone: a session still opening is aborted (the adapter kills its process), an open one is
   * interrupted and closed. Waits at most `ms` per run — by then the adapters have force-killed their processes.
   * Only after this may the connection's folder be removed.
   */
  async stopConnection(connectionId: string, ms = 10_000): Promise<void> {
    // Every session of this connection, including those of runs that have already ended while still opening.
    const mine = [...(this.sessionsByConnection.get(connectionId) ?? [])];
    for (const e of mine) e.abort.abort();
    const asides = this.stopAsides((t) => t.connectionId === connectionId);
    for (const r of this.db
      .select()
      .from(runs)
      .where(and(eq(runs.connectionId, connectionId), inArray(runs.status, ["queued", "running"])))
      .all())
      void this.interrupt(r.id);
    await Promise.all(
      [...mine.map((e) => e.work), asides].map((work) =>
        Promise.race([work, new Promise<void>((r) => setTimeout(r, ms).unref())]),
      ),
    );
  }

  /**
   * Whether no run of the conversation has a session opening, running or closing any more (#54: a deleted
   * conversation's runs were dropped — their processes are being stopped). Waits up to `ms` for that; false when it
   * is still not so then (the caller tries again later — never goes on as if it were).
   */
  async quiet(conversationId: string, ms = 10_000): Promise<boolean> {
    const work: Promise<unknown>[] = [
      ...(this.workByConversation.get(conversationId) ?? []),
      ...[...this.asides].filter((t) => t.conversationId === conversationId).map((t) => t.work),
    ];
    if (!work.length) return true;
    let timer: NodeJS.Timeout | undefined;
    const done = await Promise.race([
      Promise.all(work).then(() => true),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), ms);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
    return done;
  }

  /**
   * Events after `afterSeq`, in order — scrubbed again on the way out (round 24): a secret registered after an
   * event was stored never comes back in a replay or a resumed stream.
   */
  eventsAfter(id: string, afterSeq: number): { seq: number; data: StreamEvent }[] {
    // The whole run as one stream (round 25: deltas joined must not rebuild a secret), then the part asked for.
    const all = this.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, id))
      .orderBy(asc(runEvents.seq))
      .all()
      .map((e) => ({ seq: e.seq, data: e.data as StreamEvent }));
    // A place list's update carries the part its message holds as read (#362 round 4: the one judgement).
    const shown = this.placeListsShown();
    const kindOf = kindIn(this.db, this.get(id)?.conversationId ?? "");
    const names = new Map<string, string>();
    return scrubEventSequence(all)
      .map((e, k) => {
        const stored = all[k]!.data;
        if (stored.type === "tool_start") names.set(stored.callId, stored.name);
        if (e.data.type === "tool_start")
          return { ...e, data: { ...e.data, input: callShown(e.data.name, e.data.input, kindOf, true) } };
        // An answer to a call that read a document goes without its text (#545), one whose call is not here too.
        if (e.data.type === "tool_end" && stored.type === "tool_end")
          return {
            ...e,
            data: { ...e.data, output: readRecorded(takeCall(names, stored.callId), e.data.output) },
          };
        const part = stored.type === "part_update" ? shown(stored) : undefined;
        return part ? { ...e, data: { ...e.data, part } as StreamEvent } : e;
      })
      .filter((e) => e.seq > afterSeq);
  }

  /** Live event feed of a running run (undefined once it has ended). */
  subscribe(
    id: string,
    onEvent: (seq: number, e: StreamEvent) => void,
    onEnd: () => void,
  ): (() => void) | undefined {
    const live = this.live.get(id);
    if (!live) return undefined;
    live.emitter.on("event", onEvent);
    live.emitter.once("end", onEnd);
    return () => {
      live.emitter.off("event", onEvent);
      live.emitter.off("end", onEnd);
    };
  }

  /** Runs this process is executing right now. */
  liveCount(): number {
    return this.live.size;
  }

  /**
   * On shutdown (preClose): ends every open event stream, stops runtimes and releases their sessions without
   * waiting on a runtime that hangs. The runs themselves are failed by `recover()` on the next start.
   */
  async shutdown(): Promise<void> {
    this.stopping = true;
    const entries = [...this.live.entries()];
    const lives = entries.map(([, l]) => l);
    this.live.clear();
    for (const [id] of entries) this.mcpTokens.revokeRun(id); // runtimes must not call our tools any more
    for (const live of lives) {
      clearTimeout(live.graceTimer);
      live.settled = true;
      if (!live.session) live.abort.abort(); // sessions still opening: their processes go too
      fireInterrupt(live);
      live.emitter.emit("end"); // closes the SSE streams following these runs
    }
    await Promise.all([
      ...lives.map((live) => closeSession(live)),
      // Bounded as `closeSession` is.
      Promise.race([this.stopAsides(() => true), new Promise<void>((r) => setTimeout(r, 2000).unref())]),
    ]);
  }

  /** True when the run ended long enough ago that its events were purged. */
  eventsExpired(r: RunRow): boolean {
    return r.endedAt !== null && this.now() - r.endedAt > EVENT_RETENTION_MS;
  }

  /** Deletes events of runs that ended more than an hour ago. */
  purgeEvents(): number {
    const cutoff = this.now() - EVENT_RETENTION_MS;
    const ended = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(isNotNull(runs.endedAt), lt(runs.endedAt, cutoff)));
    return this.db.delete(runEvents).where(inArray(runEvents.runId, ended)).run().changes;
  }

  // ---- internals ----

  /**
   * True only while `closeLeft` judges: what it adds (source notes, cards, file chips) goes into the stored answer, with
   * no `part_update` — it may have been streamed already, and a judgement that keeps failing would add one each time.
   */
  private noPartEvents = false;

  private emit(runId: string, event: StreamEvent): boolean {
    if (this.noPartEvents && event.type === "part_update") return false;
    const e = this.store(runId, event);
    if (e) this.live.get(runId)?.emitter.emit("event", e.seq, e.data);
    return e !== undefined;
  }

  /** Stores an event without streaming it; undefined when it was left out or the run is gone. */
  private store(runId: string, event: StreamEvent): { seq: number; data: StreamEvent } | undefined {
    // Last net for every event stored and streamed (review round 23): no known secret, whatever produced it.
    // Text deltas were scrubbed with their holdback already; `tail: false` keeps them as they are. #297: and none in the
    // event's JSON text as it is stored and streamed — one that cannot be taken out leaves the event out.
    // PR #346 r1 P1-1: masked with its structure kept (keys as they are, `StreamEvent` still accepting it).
    const checked = storedJson(StreamEvent.parse(event), { column: "run_events.data", tail: false });
    if (!checked.ok) {
      logEvent(this.opts.log, "warn", "secrets.payload_blocked", { runId, errorCode: SECRET_BLOCKED });
      return undefined;
    }
    const data = checked.value;
    const seq = this.db.$client
      .transaction(() => {
        const r = this.db
          .update(runs)
          .set({ nextEventSeq: sql`${runs.nextEventSeq} + 1` })
          .where(eq(runs.id, runId))
          .returning({ seq: runs.nextEventSeq })
          .get();
        if (!r) return undefined; // the run is gone (its conversation was deleted)
        const s = r.seq - 1;
        this.db.insert(runEvents).values({ runId, seq: s, data, createdAt: this.now() }).run();
        return s;
      })
      .immediate();
    return seq === undefined ? undefined : { seq, data };
  }

  /** Ends a live run exactly once: saves the reply so far and records the outcome. Later calls do nothing. */
  private settle(runId: string, status: "done" | "interrupted" | "failed", code: string | null): void {
    const live = this.live.get(runId);
    if (!live || live.settled) return;
    live.settled = true;
    clearTimeout(live.graceTimer);
    // Ended while its session was still opening (the grace period ran out): that open is cancelled.
    if (!live.session) live.abort.abort();
    try {
      this.writeEnd(runId, live, status, code);
    } catch (e) {
      // #280: let go first (`closeLeft` leaves a live run alone), then failed as a run left by a restart is.
      logEvent(this.opts.log, "warn", "run.settle_failed", { runId, err: e });
      this.drop(runId, live);
      this.closeLeft(runId);
    }
  }

  private writeEnd(
    runId: string,
    live: Live,
    status: "done" | "interrupted" | "failed",
    code: string | null,
  ): void {
    const row = this.get(runId);
    if (!row) return this.drop(runId, live);
    this.releaseHeld(row, live);
    this.attachNoteTo(row, live.parts);
    // #362 rounds 4–5, design v5 2.4: an answer with place lists is committed by their judgement — at its end from the
    // lists as they were made, with its last neighbours and the status it ends with (a value that only the reply so
    // far held — the list then last — hides nothing now). A list that changes is streamed again before `done`, so the
    // stream, the stored answer and its updates agree.
    // #297: an answer a known value could not be taken out of is not stored — then the run did not succeed (whatever
    // part of it was stored before stays as it was): failed, the cause logged with its fixed code.
    const saved = live.placeSlots.size
      ? this.commitPlaces(row, live, "end", new Set(), MESSAGE_STATUS[status])
      : this.conversations.updateMessage(row.assistantMessageId, { parts: live.parts });
    if (!saved) {
      logEvent(this.opts.log, "warn", "secrets.payload_blocked", { runId, errorCode: SECRET_BLOCKED });
      status = "failed";
      code = "runtime_error";
    } else this.storePlaceUpdates(row);
    this.finish(row, status, code);
    void closeSession(live);
  }

  /**
   * The server's notes at the end of an answer, however the run ended (also when it is recovered after a
   * restart): appended to `parts` and streamed before `done`. A broken check never breaks the reply.
   *
   * The source note (#185, docs/decisions/sources.md): one per answer on the screen, made of the parts below — each
   * due **only by provenance** (the tools this answer called, `sources/provenance.ts`, or numbers it carries over
   * from the answer before, checked again), never by what its text looks like:
   * - finance sources (#30): an answer that called a finance tool gets the finance part (its sources with their
   *   as-of times, what the answer left out, the disclaimer);
   * - numbered citations (#25): an answer that used a web or file source tool, cited, or carries earlier numbers
   *   gets the citation part (each `[n]` with its server-checked status, paragraphs without a citation).
   */
  private attachNoteTo(row: RunRow, parts: MessagePart[]): void {
    this.syncArtifactRefs(row, parts);
    this.syncFileRefs(row, parts);
    this.syncFinanceTables(row, parts);
    this.syncPlaceLists(row, parts);
    if (!parts.some((p) => p.type === "finance_note")) {
      try {
        const note = financeNote(parts);
        if (note) this.pushNote(row, parts, note);
      } catch {
        // no note rather than no reply
      }
    }
    if (!parts.some((p) => p.type === "citation_note")) {
      try {
        const note = citationNote(
          row.id,
          parts,
          this.citations,
          {
            conversationId: row.conversationId,
            userId: row.userId,
            previous: () => this.previousCitations(row),
            ...(this.opts.fileRecheck ? { recheckFile: this.opts.fileRecheck } : {}),
          },
          // #391 ②: a line with only the link to an artifact of this conversation — whose it is, by our own rows.
          (id) => this.artifacts.get(id)?.conversationId === row.conversationId,
        );
        if (note) this.pushNote(row, parts, note);
      } catch {
        // no note rather than no reply
      }
    }
  }

  /**
   * The citations of the newest earlier answer of the conversation with a citation note (#150, numbers carried
   * over — `citationNote`): active messages before this reply, the server's own notes only. The search stops at an
   * answer that numbered things of its own (review #186 2차: a list, a search, a fetch, a read, a citation —
   * `ownsNumbers`) without a note to carry: a number after it may mean its item, never an older answer's source. A
   * plain answer (no such tool) with only flagged markers (`unbacked`, #185) is looked past.
   */
  private previousCitations(row: RunRow): CitationEntry[] {
    const self = this.conversations.messageById(row.assistantMessageId);
    if (!self) return [];
    const earlier = this.conversations
      .messages(row.conversationId, { limit: 10_000 })
      .filter((m) => m.role === "assistant" && m.seq < self.seq);
    for (const m of earlier.reverse()) {
      const parts = m.parts as MessagePart[];
      const note = parts.find((p) => p.type === "citation_note");
      if (note && !note.unbacked && note.citations.length) return note.citations;
      if (parts.some((p) => p.type === "tool_call" && ownsNumbers(p.name))) return [];
    }
    return [];
  }

  /** A tool call's input as recorded: a document that would show a known value (#423) leaves its text out. */
  private withoutShown(run: RunRow, name: string, input: unknown): unknown {
    return callShown(name, input, kindIn(this.db, run.conversationId));
  }

  /**
   * The reply's artifact cards (#28): one `artifact_ref` per artifact this run created or changed, naming the
   * newest version the run wrote. Taken from the stored versions (what our MCP tools wrote for this run's token),
   * never from the runtime's own report; a card already there is moved on to a newer version. Never breaks a reply.
   */
  private syncArtifactRefs(row: RunRow, parts: MessagePart[]): void {
    let refs: { artifactId: string; version: number }[];
    try {
      refs = this.artifacts.refsOfRun(row.conversationId, row.id);
    } catch {
      return;
    }
    // The finance table and chart a `finance_chart` call stored (#306, financials bars too): marked from their first
    // card on, whatever tool ends first, so a run started here never leaves the chat for them.
    let finance = new Set<string>();
    // A moving picture (#758): the same.
    const motion = new Set<string>();
    try {
      finance = new Set(this.artifacts.financePairs(row.id).flatMap((p) => [p.tableId, p.chartId]));
      for (const r of refs)
        if (this.artifacts.motionOf(r.artifactId, r.version).motion) motion.add(r.artifactId);
    } catch {
      // unmarked cards rather than no cards
    }
    for (const ref of refs) {
      const part: MessagePart = {
        type: "artifact_ref",
        artifactId: ref.artifactId,
        version: ref.version,
        ...(finance.has(ref.artifactId) ? { finance: true as const } : {}),
        ...(motion.has(ref.artifactId) ? { motion: true as const } : {}),
      };
      const at = parts.findIndex((p) => p.type === "artifact_ref" && p.artifactId === ref.artifactId);
      if (at === -1) {
        parts.push(part);
      } else if ((parts[at] as { version?: number }).version !== ref.version) {
        parts[at] = part;
      } else continue;
      const i = at === -1 ? parts.length - 1 : at;
      const partIndex = parts.slice(0, i + 1).filter((p) => p.type !== "reasoning").length - 1;
      this.emit(row.id, { type: "part_update", messageId: row.assistantMessageId, partIndex, part });
    }
  }

  /**
   * The reply's file chips (#49): one `file_ref` per file this run made with `doc_create` — taken from the file
   * store (rows our tool wrote for this run's reply), never from the runtime's own report. Never breaks a reply.
   */
  private syncFileRefs(row: RunRow, parts: MessagePart[]): void {
    let made: { id: string; name: string; figure?: FileFigure | undefined }[];
    try {
      made = this.opts.generatedFiles?.(row.conversationId, row.assistantMessageId) ?? [];
    } catch {
      return;
    }
    for (const f of made) {
      if (parts.some((p) => p.type === "file_ref" && p.fileId === f.id)) continue;
      // A web picture (#307): its figure number, caption and source — from the server's own record.
      const part: MessagePart = {
        type: "file_ref",
        fileId: f.id,
        name: f.name,
        ...(f.figure ? { figure: f.figure } : {}),
      };
      parts.push(part);
      const partIndex = parts.filter((p) => p.type !== "reasoning").length - 1;
      this.emit(row.id, { type: "part_update", messageId: row.assistantMessageId, partIndex, part });
    }
  }

  /**
   * The place list of the reply (#362): the places this run chose among its searches' (#429) become a `table` part (its
   * rows the places, its `map` field their pins and links) — handed out once by the record (`take`), so the tool's end
   * and the answer's end never add it twice. Never breaks a reply.
   */
  private syncPlaceLists(row: RunRow, parts: MessagePart[]): void {
    let lists: ReturnType<PlaceLists["take"]>;
    try {
      lists = this.opts.placeLists?.take(row.id) ?? [];
    } catch {
      return;
    }
    if (!lists.length) return;
    const added = new Set<number>();
    const live = this.live.get(row.id);
    const ours = live?.parts === parts ? live : undefined;
    for (const l of lists) {
      const part = placeTablePart(l.places, l.asOf);
      parts.push(part);
      added.add(parts.length - 1);
      if (!ours) continue;
      // Its slot (④, design v4 2.2), and the list as made (③, round 5): what the answer as it ends is judged from.
      ours.placeSlots.add(parts.length - 1);
      if (isPlaceList(part)) ours.placeRaw.set(parts.length - 1, part);
    }
    // Exactly as they will be stored (C15), by the one judgement every reader takes them from (#362 round 4) — in the
    // answer as it is now, committed before it is streamed: the stream shows what storage keeps.
    if (ours) {
      this.watchPlaces();
      this.commitPlaces(row, ours, "add", added);
    }
  }

  /**
   * #362 design v5 2.4 — a live answer with place lists, saved: its lists judged and the answer stored as one, then
   * streamed. At each save (`flush`), a list added (`syncPlaceLists`), a value registered (`watchPlaces`) and its end
   * (`settle`):
   * 1. the answer as it is, its lists (③) as last committed — a list hidden stays hidden while it runs; at its `end`,
   *    as made (`placeRaw`): only then can one come back.
   * 2. the judgement and storage to their common fixed point (`placesStored`) — computed, nothing written yet;
   * 3. written as it is (`writeStoredParts`): what is stored is what every reader's judgement gives;
   * 4. then streamed: each slot (④) whose part is not what it was last streamed as, and each one just `added` — the
   *    `[숨김]` part on its own (the model's next words a part of their own) — its stored updates made that part.
   * False: storage could not make the answer clean (nothing written, nothing streamed; the row keeps what it had).
   * One synchronous pass: no value is registered in between.
   */
  private commitPlaces(
    row: RunRow,
    live: Live,
    at: "save" | "add" | "notice" | "end",
    added: ReadonlySet<number> = new Set(),
    status?: MessageRow["status"],
  ): boolean {
    const parts = live.parts;
    const start = parts.map((p, k): MessagePart => (at === "end" ? (live.placeRaw.get(k) ?? p) : p));
    // The answer as the API sends it (its row; one always exists while it runs — else its id and conversation).
    const msg = this.conversations.messageById(row.assistantMessageId);
    const shell = messageShell({
      ...(msg ?? {
        id: row.assistantMessageId,
        conversationId: row.conversationId,
        seq: 0,
        role: "assistant",
        runtime: null,
        model: null,
        effort: null,
        status: "streaming",
        revision: 0,
        replaces: null,
        createdAt: 0,
      }),
      ...(status ? { status } : {}),
    });
    // Each part's public index — the one it was streamed with, and (storage never adds nor takes away a public part,
    // `storedParts`) the one the stored message has it at: one index for every reader (review round 7).
    const publicAt: number[] = [];
    let n = 0;
    for (const p of parts) publicAt.push(INTERNAL_PART_TYPES.has(p.type) ? -1 : n++);
    const events = new Set<number>(live.placeEvents);
    for (const k of added) events.add(publicAt[k]!);
    const fin = placesStored(start, shell, { events, scan: live.placeScan });
    if (fin.capped) logEvent(this.opts.log, "warn", "places.judge_capped", { runId: row.id });
    if (!fin.ok) return false;
    const shown = publicParts(fin.value);
    this.conversations.writeStoredParts(row.assistantMessageId, fin.value, live.placeScan.stored);
    const changed: number[] = [];
    for (const k of [...live.placeSlots].sort((x, y) => x - y)) {
      const part = shown[publicAt[k]!]!;
      if (part.type === "text") standalone.add(part);
      parts[k] = part;
      const json = JSON.stringify(part);
      if (!added.has(k) && live.placeSent.get(k) === json) continue;
      live.placeSent.set(k, json);
      changed.push(publicAt[k]!);
      const sent = this.emit(row.id, {
        type: "part_update",
        messageId: row.assistantMessageId,
        partIndex: publicAt[k]!,
        part,
      });
      if (sent) live.placeEvents.add(publicAt[k]!);
    }
    if (changed.length) this.storePlaceUpdates(row, new Set(changed));
    return true;
  }

  /**
   * #362 design v5 2.4: a value registered while answers with place lists run — each committed again right away
   * (before the background rescrub's pass, which only waits for its turn here): its stream, stored answer and updates
   * never hold a list the value now hides. Watched only while such an answer runs.
   */
  private offPlaces: (() => void) | undefined;
  private watchPlaces(): void {
    this.offPlaces ??= knownSecrets.onRegistered(() => {
      let any = false;
      for (const [id, live] of this.live) {
        if (live.settled || !live.placeSlots.size) continue;
        any = true;
        // Never breaks whoever registered the value: a commit that cannot be made now is made at the next save.
        try {
          const row = this.get(id);
          if (row) this.commitPlaces(row, live, "notice");
        } catch {
          // the next save commits it
        }
      }
      if (!any) {
        this.offPlaces?.();
        this.offPlaces = undefined;
      }
    });
  }

  /**
   * #362 round 5: the run's stored place list updates made what its message holds now (as stored: judged) — at the
   * answer's end, after a restart, and for the slots a live commit streamed anew (`only`, public indices). A replay
   * sends the message's part anyway (`eventsAfter`); this keeps the rows the same (an update stored while the reply so
   * far hid the list, or before a restart hid it). Only a place list's slot (design v3 2.2, `isPlaceSlot`). Never one
   * left out.
   */
  private storePlaceUpdates(r: RunRow, only?: ReadonlySet<number>): void {
    const msg = this.conversations.messageById(r.assistantMessageId);
    if (!msg) return;
    const shown = publicParts(msg.parts as MessagePart[]);
    const rows = this.db.$client
      .prepare(
        `select seq, data from run_events where run_id = ? and json_extract(data, '$.type') = 'part_update'`,
      )
      .all(r.id) as { seq: number; data: string }[];
    for (const e of rows) {
      const data = JSON.parse(e.data) as Extract<StreamEvent, { type: "part_update" }>;
      if (only && !only.has(data.partIndex)) continue;
      const part = shown[data.partIndex];
      if (data.messageId !== msg.id || !part || !isPlaceSlot(data, shown)) continue;
      const next = placeUpdateAsStored(data, part);
      if (next !== null && next !== e.data)
        this.db.$client
          .prepare("update run_events set data = ? where run_id = ? and seq = ?")
          .run(next, r.id, e.seq);
    }
  }

  /**
   * The part a place list's update replays with (#362 round 4, design v3 2.2): for an update of a place list's slot
   * (`isPlaceSlot`: its part a list, or its message's part there as stored), the part its message holds at that index
   * as read (`ConversationStore.read` — the one judgement); a list's update whose message does not hold that index
   * yet (a stream replayed before the answer was saved): the list judged in its update alone. Undefined: an update of
   * another part (replayed as it is). One message read per replay.
   */
  private placeListsShown(): (e: Extract<StreamEvent, { type: "part_update" }>) => MessagePart | undefined {
    const msgs = new Map<string, { stored: PublicPart[]; read: MessagePart[] } | undefined>();
    return (e) => {
      if (!msgs.has(e.messageId)) {
        const m = this.conversations.messageById(e.messageId);
        msgs.set(
          e.messageId,
          m
            ? { stored: publicParts(m.parts as MessagePart[]), read: this.conversations.read(m).parts }
            : undefined,
        );
      }
      const m = msgs.get(e.messageId);
      if (!isPlaceSlot(e, m?.stored)) return undefined;
      return m?.read[e.partIndex] ?? judgedUpdatePart(e);
    };
  }

  /**
   * The finance table of the reply (#31): for each `finance_chart` result, its `table` artifact as a `table` part
   * (sortable, a source and an as-of column on every row) — read from the version **this run stored** (never from
   * the runtime's report: the result only names which artifact), so the part and the artifact are the same data.
   * One part per artifact, naming the version it shows (`artifactVersion`): when this run stores a newer version
   * (an `artifact_update` later in the same run), the part is replaced in place and streamed again, like the card
   * (review #111). Another run's versions never touch this answer (`refsOfRun` is this run's). Never breaks a reply.
   *
   * The chart drawn above it (#306): the part names (`chart`, ids only) the chart version the same call stored —
   * taken from the pair that call recorded itself (`financePairs`, never inferred from the runtime's report; a
   * recorded table gets its part even when no result reached the run), for price lines, comparisons and candles, and
   * only while this run's newest versions of the table and the chart are still exactly that pair. An edit of either one
   * in the same run breaks the pair: the part names no chart from then on (the chart's card stays), at its index —
   * also when the edited table cannot be read (rescrubbed): the part then keeps its rows and only loses the chart.
   * Each table on its own: one that fails never stops the others.
   */
  private syncFinanceTables(row: RunRow, parts: MessagePart[]): void {
    let ids: string[];
    let refs: { artifactId: string; version: number }[];
    let pairs: ReturnType<ArtifactStore["financePairs"]>;
    try {
      const calls = new Set(
        parts.flatMap((p) =>
          p.type === "tool_call" && p.name.replace(OUR_TOOL_PREFIX, "") === FINANCE_CHART_TOOL.name
            ? [p.id]
            : [],
        ),
      );
      pairs = this.artifacts.financePairs(row.id);
      if (!calls.size && !pairs.length) return;
      refs = this.artifacts.refsOfRun(row.conversationId, row.id);
      // The tables the calls recorded themselves come first — also when no result reached the run (stopped or
      // recovered between the store and the tool's end, review #309 r2) — then those a result names (as before).
      const found = new Set<string>(pairs.map((p) => p.tableId));
      for (const p of parts) {
        if (p.type !== "tool_result" || p.isError || !calls.has(p.callId)) continue;
        const out = (typeof p.output === "string" ? safeJson(p.output) : p.output) as {
          table?: { artifactId?: unknown };
        } | null;
        const id = out?.table?.artifactId;
        if (typeof id === "string") found.add(id);
      }
      ids = [...found];
    } catch {
      return; // no table part rather than no reply (the artifact card is there)
    }
    for (const id of ids)
      try {
        this.syncFinanceTable(
          row,
          parts,
          id,
          refs,
          pairs.find((p) => p.tableId === id),
        );
      } catch {
        // this table only
      }
  }

  private syncFinanceTable(
    row: RunRow,
    parts: MessagePart[],
    id: string,
    refs: { artifactId: string; version: number }[],
    pair: ReturnType<ArtifactStore["financePairs"]>[number] | undefined,
  ): void {
    const ref = refs.find((r) => r.artifactId === id);
    const a = ref && this.artifacts.get(id);
    if (!ref || !a || a.kind !== "table") return;
    // The pair holds while this run's newest table and chart versions are the ones the call recorded — and only a
    // price line, comparison or candle chart is drawn in the answer (financials bars stay cards).
    const chart =
      pair?.inlineChart &&
      pair.tableVersion === ref.version &&
      refs.some((r) => r.artifactId === pair.chartId && r.version === pair.chartVersion)
        ? { artifactId: pair.chartId, version: pair.chartVersion }
        : undefined;
    const at = parts.findIndex((q) => q.type === "table" && q.artifactId === id);
    const shown = at === -1 ? undefined : (parts[at] as Extract<MessagePart, { type: "table" }>);
    const sameChart =
      shown?.chart?.artifactId === chart?.artifactId && shown?.chart?.version === chart?.version;
    if (shown && shown.artifactVersion === ref.version && sameChart) return;
    let data: TableData | undefined;
    try {
      const v = this.artifacts.version(id, ref.version);
      const parsed = v ? TableData.safeParse(JSON.parse(v.content)) : undefined;
      data = parsed?.success ? parsed.data : undefined;
    } catch {
      data = undefined; // unreadable (a rescrubbed version is no JSON)
    }
    let part: MessagePart;
    if (data)
      part = {
        type: "table",
        artifactId: id,
        artifactVersion: ref.version,
        columns: data.columns.map((label, i) => ({ key: `c${i}`, label })),
        rows: data.rows.map((r) => Object.fromEntries(r.map((cell, i) => [`c${i}`, cell]))),
        ...(chart ? { chart } : {}),
      };
    else if (shown?.chart && !chart) {
      // The new table cannot be read: the part keeps its rows, but the pair is gone — no chart any more.
      const { chart: _gone, ...rest } = shown;
      void _gone;
      part = rest;
    } else return;
    if (at === -1) parts.push(part);
    else parts[at] = part;
    const i = at === -1 ? parts.length - 1 : at;
    const partIndex = parts.slice(0, i + 1).filter((q) => q.type !== "reasoning").length - 1;
    this.emit(row.id, { type: "part_update", messageId: row.assistantMessageId, partIndex, part });
  }

  private pushNote(row: RunRow, parts: MessagePart[], note: FinanceNotePart | CitationNotePart): void {
    parts.push(note);
    const partIndex = parts.filter((p) => p.type !== "reasoning").length - 1;
    this.emit(row.id, { type: "part_update", messageId: row.assistantMessageId, partIndex, part: note });
  }

  /**
   * The text the known-secret scrubbers still hold (it might have become a secret with the next chunk): scrubbed
   * as finished text, appended and streamed — only when the run ends (round 24: never at a tool event).
   */
  private releaseHeld(row: RunRow, live: Live): void {
    const reasoning = live.scrub.reasoning.end();
    if (reasoning) appendText(live.parts, "reasoning", reasoning);
    const text = live.scrub.text.end();
    if (!text) return;
    const partIndex = appendText(live.parts, "text", text);
    this.emit(row.id, { type: "delta", messageId: row.assistantMessageId, partIndex, text });
  }

  /** Forgets a live run without recording anything (its rows are being deleted with the conversation). */
  private drop(runId: string, live: Live): void {
    this.mcpTokens.revokeRun(runId);
    this.opts.placeLists?.release(runId);
    if (!live.session) live.abort.abort();
    live.settled = true;
    clearTimeout(live.graceTimer);
    fireInterrupt(live);
    void closeSession(live);
    this.live.delete(runId);
    live.emitter.emit("end");
  }

  private finish(r: RunRow, status: "done" | "interrupted" | "failed", errorCode: string | null): void {
    // The message's status, the last events and the run's row are one write; they are streamed once it is committed.
    const last = this.db.$client
      .transaction(() => {
        // However the run ended (failed at once, stopped before or during its summary, recovered after a restart): a
        // summary divider whose summary was never stored leaves the history (#45).
        if (r.summaryDividerId && !this.summaries.ofRun(r.conversationId, r.id))
          this.conversations.deactivate(r.conversationId, r.summaryDividerId);
        const messageStatus = MESSAGE_STATUS[status];
        this.conversations.updateMessage(r.assistantMessageId, { status: messageStatus });
        const out: ReturnType<RunManager["store"]>[] = [];
        if (status === "failed") {
          const code = errorCode ?? "runtime_error";
          const message = FAILURE_TEXT[code] ?? FAILURE_TEXT.runtime_error!;
          out.push(this.store(r.id, { type: "error", code, message }));
        }
        out.push(this.store(r.id, { type: "done", messageId: r.assistantMessageId, status: messageStatus }));
        this.db.update(runs).set({ status, errorCode, endedAt: this.now() }).where(eq(runs.id, r.id)).run();
        return out;
      })
      .immediate();
    const live = this.live.get(r.id);
    for (const e of last) if (e) live?.emitter.emit("event", e.seq, e.data);
    this.mcpTokens.revokeRun(r.id);
    // Its place lists are in the answer by now (`attachNoteTo`), or never will be (#362).
    this.opts.placeLists?.release(r.id);
    this.live.delete(r.id);
    this.record(r, status, errorCode, live);
    live?.emitter.emit("end");
  }

  /** One log record per run, and a recent-error entry when it failed (#46). IDs, codes and numbers only. */
  private record(r: RunRow, status: string, errorCode: string | null, live: Live | undefined): void {
    const ids = { userId: r.userId, conversationId: r.conversationId, runId: r.id, runtime: r.runtime };
    const failed = status === "failed";
    const code = failed ? (errorCode ?? "runtime_error") : undefined;
    logEvent(this.opts.log, failed ? "warn" : "info", "run.finished", {
      ...ids,
      status,
      durationMs: this.now() - r.createdAt,
      ...(code ? { errorCode: code, category: runFailureCategory(code) } : {}),
      ...(live ? usageTotals(live) : {}),
      ...(failed && live?.failure !== undefined ? { err: live.failure } : {}),
    });
    if (code) this.opts.errors?.record({ source: "run", code, category: runFailureCategory(code), ...ids });
  }

  /**
   * Writes an attempt's usage (#44). A storage failure is logged (IDs and codes only) and does not fail the reply.
   */
  private recordUsage(
    run: RunRow,
    live: Live,
    attempt: number,
    report: UsageReport,
    /** A summary attempt (#45): its own purpose and model. */
    as?: { purpose: UsagePurpose; model: string },
  ): void {
    try {
      this.opts.usage?.record(
        {
          userId: run.userId,
          conversationId: run.conversationId,
          runId: run.id,
          attempt,
          runtime: run.runtime,
          model: as?.model ?? run.model,
          connectionId: run.connectionId,
          purpose: as?.purpose ?? live.purpose,
        },
        report,
      );
    } catch (e) {
      logEvent(this.opts.log, "warn", "usage.record_failed", {
        userId: run.userId,
        conversationId: run.conversationId,
        runId: run.id,
        runtime: run.runtime,
        attempt,
        purpose: as?.purpose ?? live.purpose,
        err: e,
      });
    }
  }

  private toolEnded(run: RunRow, t: { name: string; startedAt: number } | undefined, isError: boolean): void {
    const ids = {
      userId: run.userId,
      conversationId: run.conversationId,
      runId: run.id,
      runtime: run.runtime,
    };
    // Only known tool names are logged; whatever else a runtime reports becomes "other".
    const tool = toolLabel(t?.name ?? "other");
    logEvent(this.opts.log, isError ? "warn" : "info", "tool.finished", {
      ...ids,
      tool,
      status: isError ? "error" : "ok",
      ...(t ? { durationMs: this.now() - t.startedAt } : {}),
    });
    if (isError)
      this.opts.errors?.record({ source: "tool", code: "tool_error", category: "tool", tool, ...ids });
  }

  /** The model's context window (#45). */
  private windowOf(adapter: RuntimeAdapter, model: string): number {
    return contextWindowOf(adapter.capabilities().models.find((m) => m.id === model));
  }

  /**
   * Whether the next reply's fresh context needs a new summary, and whether it uses one at all (#45). `begin` asks
   * at the divider point: the history then is every active message before the turn's input (a regenerate keeps its
   * user message active, so a trailing user message is the input and left out).
   */
  private summaryDue(
    run: { conversationId: string; userId: string; skills?: readonly string[] | undefined },
    adapter: RuntimeAdapter,
    model: string,
    inputText: string | undefined,
  ): { summarize: boolean; inUse: boolean } {
    const conversationId = run.conversationId;
    const active = this.conversations.messages(conversationId, { limit: 10_000 });
    const trailingUser = active.at(-1)?.role === "user" ? active.at(-1) : undefined;
    const history = trailingUser ? active.slice(0, -1) : active;
    const input =
      inputText ??
      (trailingUser ? messageText(trailingUser.parts as MessagePart[], { attachments: true }) : "");
    const current = this.summaries.current(conversationId, history);
    // The documents the session would get come off the budget first (#144, spec §2).
    const opts = this.withDocs(this.instructionsFor({ ...run, runtime: adapter.id, model }).docTokens);
    const summarize =
      needsSummary(history, current, this.windowOf(adapter, model), opts, input) &&
      messagesToFold(history, current, opts).length > 0;
    return { summarize, inUse: summarize || current !== null };
  }

  /** #45's options with the documents' tokens reserved on top (spec §2 #45와의 관계). */
  private withDocs(docTokens: number): ContextOptions {
    return { ...this.contextOpts, reserveTokens: this.contextOpts.reserveTokens + docTokens };
  }

  /**
   * The system instructions of a fresh session (#20) with 내 지침 (#144, spec §2): AGENT (family-wide → youth →
   * account), then SOUL / USER / MEMORY in the user material box. The documents' share is `DOC_BUDGET_RATIO` of the
   * model's window, counted in UTF-8 bytes with everything around them; over it, MEMORY's last items go first, then
   * USER's. Built from the user, the conversation and the tools, the same for every runtime.
   */
  private instructionsFor(run: {
    conversationId: string;
    userId: string;
    runtime: string;
    model: string;
    skills?: readonly string[] | undefined;
  }): RunInstructions {
    const adapter = this.registry.get(run.runtime as RuntimeId)!;
    const caps = adapter.capabilities();
    const mcp = caps.usesTools || caps.runTools ? this.opts.mcp : undefined;
    // Per user: a skill the user may not use is not even offered (and the MCP server refuses it anyway).
    const tools = mcp ? trustOurTools(mcp.toolNamesFor(run.userId, run.skills, run.conversationId)) : [];
    const conv = this.conversations.get(run.conversationId)!;
    const user = this.db.select({ youth: users.youth }).from(users).where(eq(users.id, run.userId)).get();
    let docs: DocSet = EMPTY_DOCS;
    try {
      docs = this.opts.memory?.docSet(run.userId) ?? EMPTY_DOCS;
    } catch {
      // the documents could not be read: the session starts without them rather than not at all
    }
    const base = {
      user: { youth: user?.youth === true },
      mode: conv.researchMode ? ("research" as const) : ("normal" as const),
      tools,
      now: new Date(this.now()),
      templates: this.templates,
    };
    const plain = assembleInstructions(base);
    const agent = {
      agentCommon: docs.agentCommon?.text ?? null,
      agentAccount: docs.agentAccount?.text ?? null,
    };
    const withAgent = assembleInstructions({ ...base, docs: agent });
    const fitted = fitMaterial(
      docs,
      docBudgetBytes(this.windowOf(adapter, run.model)) - utf8Bytes(withAgent.text) - 2,
    );
    const instructions = fitted.text
      ? assembleInstructions({ ...base, docs: { ...agent, material: fitted.text } })
      : withAgent;
    return {
      tools,
      mcp,
      instructions,
      docsKey: docVersionsKey(docs),
      dropped: fitted.dropped,
      docTokens: Math.max(0, utf8Bytes(instructions.text) - utf8Bytes(plain.text)),
    };
  }

  /**
   * The context of the run's fresh session (#45, FR-3.6): the current summary and the messages after it. When a new
   * summary is due (decided by `begin`, or here for a run begun without a divider point) it is written first, with
   * the summary model on the run's connection. A summary that cannot be written never breaks the reply: its divider
   * goes, and the session gets the newest messages that fit.
   */
  private async contextFor(
    run: RunRow,
    live: Live,
    history: MessageRow[],
    input: { text: string; messageId: string | null },
    docTokens = 0,
  ): Promise<RunContext> {
    const adapter = this.registry.get(run.runtime as RuntimeId)!;
    const window = this.windowOf(adapter, run.model);
    const opts = this.withDocs(docTokens);
    // The user's message is never cut: when it alone (with the reserve) does not fit the window, the run fails before
    // anything is sent or summarised (review #106 round 2).
    if (overflows([], null, window, opts, input.text)) throw new RuntimeFailure("context_too_large");
    const current = this.summaries.current(run.conversationId, history);
    // Decided again with the turn's real message (review #106): `begin` may not have known it, or not at all.
    const summarize =
      live.summaryPlan?.summarize === true || needsSummary(history, current, window, opts, input.text);
    const fold = summarize ? messagesToFold(history, current, opts) : [];
    let written: RunContext["summary"] = null;
    let failed = false;
    let ended: unknown;
    if (fold.length) {
      try {
        written = await this.writeSummary(run, live, adapter, current, fold, history);
      } catch (e) {
        if (e instanceof RunEndedError || live.settled || live.interruptRequested) ended = e;
        else {
          failed = true;
          logEvent(this.opts.log, "warn", "context.summary_failed", {
            userId: run.userId,
            conversationId: run.conversationId,
            runId: run.id,
            runtime: run.runtime,
            errorCode: "summary_failed",
            err: e,
          });
        }
      }
    }
    // No new summary: its divider (if `begin` wrote one) is taken back before anything refers to it.
    const dividerId = live.summaryPlan?.dividerId;
    if (!written && dividerId) {
      this.conversations.deactivate(run.conversationId, dividerId);
      history = history.filter((m) => m.id !== dividerId);
    }
    if (ended !== undefined) throw ended;
    let summary = written ?? current;
    let messages = history.filter((m) => !summary || m.seq > summary.throughSeq);
    // A summary that could not be written, or a context that would not fit the window with the turn's message even
    // so: the newest messages that fit go to a *fresh* session — one that holds more would get the whole history
    // again by being resumed — and that session is marked trimmed, so it is never resumed either (review #106 round
    // 2: once the decision changes, e.g. a higher ratio after a restart, it would pass for the full history).
    let trimmed = false;
    if (failed || overflows(messages, summary, window, opts, input.text)) {
      messages = trimToFit(history, summary, window, opts, input.text);
      trimmed = true;
      // The summary itself and the message do not fit together: the newest messages that fit without it.
      if (summary && overflows(messages, summary, window, opts, input.text)) {
        summary = null;
        messages = trimToFit(history, null, window, opts, input.text);
      }
    }
    return { history, summary, messages, trimmed, inputMessageId: input.messageId };
  }

  /**
   * The summary model (#45): the runtime's cheap model when this user may use it on the run's own connection
   * (RunAccess decides, as for a run), otherwise the run's model.
   */
  private summaryModel(run: RunRow, adapter: RuntimeAdapter): { model: string; effort: string | null } {
    const cheap = this.cheapModel(run, adapter);
    return cheap && cheap.model !== run.model ? cheap : { model: run.model, effort: run.effort };
  }

  /** The runtime's cheap model, when this user may use it now on the run's own connection. */
  private cheapModel(
    run: RunRow,
    adapter: RuntimeAdapter,
  ): { model: string; effort: string | null } | undefined {
    const caps = adapter.capabilities();
    const cheap = caps.models.find((m) => m.cheap);
    if (!cheap) return undefined;
    if (!this.opts.connections) return { model: cheap.id, effort: cheap.defaultEffort ?? null };
    try {
      const s = this.opts.connections.resolve({
        userId: run.userId,
        runtime: adapter.id,
        capabilities: caps,
        requested: { model: cheap.id, ...(run.connectionId ? { connectionId: run.connectionId } : {}) },
        current: { model: null, effort: null },
      });
      if ((s.connectionId ?? null) === (run.connectionId ?? null))
        return { model: s.model.id, effort: s.effort };
    } catch {
      // not allowed for this user (or not on this connection)
    }
    return undefined;
  }

  /**
   * Writes the summary of `fold` on top of `previous` (#45): a session of its own on the run's connection, no tools,
   * the summary instructions. Its usage is a separate attempt of the run with purpose `summary` (#44). The text is
   * scrubbed when stored (SummaryStore).
   */
  private async writeSummary(
    run: RunRow,
    live: Live,
    adapter: RuntimeAdapter,
    previous: SummaryRef | null,
    fold: MessageRow[],
    history: MessageRow[],
  ): Promise<SummaryRef & { id: string }> {
    const { model, effort } = this.summaryModel(run, adapter);
    const attempt = nextAttempt(live);
    const startedAt = this.now();
    const ctx = rescrub({
      conversationId: run.conversationId,
      userId: run.userId,
      connectionId: run.connectionId ?? undefined,
      connectionVersion: run.connectionVersion ?? undefined,
      signal: live.abort.signal,
      history: contextHistory(fold),
      ...(previous
        ? { summary: { text: previous.summary, throughMessageId: previous.throughMessageId } }
        : {}),
      systemPrompt: SUMMARY_INSTRUCTIONS,
      model,
      effort: effort ?? undefined,
      tools: [],
      ephemeral: true, // one question, never resumed (#290)
    });
    if (live.settled || live.interruptRequested || this.stopping) throw new RunEndedError();
    const session = await this.startTracked(adapter, ctx, run, live);
    let text = "";
    try {
      if (live.settled || live.interruptRequested) throw new RunEndedError();
      const turn = session.turn({ text: SUMMARY_REQUEST, model, effort: effort ?? undefined });
      live.turn = turn;
      for await (const ev of turn.events) {
        if (live.settled) break;
        if (ev.type === "text_delta") text += ev.text;
        else if (ev.type === "usage") {
          const report = usageReport(ev);
          live.usage.set(attempt, report);
          this.recordUsage(run, live, attempt, report, { purpose: "summary", model });
        } else if (ev.type === "limit") throw new Error("summary_limit");
      }
    } finally {
      live.turn = undefined;
      if (session.exited) live.exits.push(session.exited());
      await session.close().catch(() => {});
      // A one-off session (never resumed, no row): its state is forgotten now, however the summary ended (#54).
      this.opts.forgetSession?.({
        conversationId: run.conversationId,
        runtime: run.runtime,
        connectionId: run.connectionId,
        userId: run.userId,
        externalSessionId: session.externalSessionId,
      });
    }
    if (live.settled || live.interruptRequested) throw new RunEndedError();
    if (!text.trim()) throw new Error("empty_summary");
    const u = live.usage.get(attempt);
    logEvent(this.opts.log, "info", "context.summarized", {
      userId: run.userId,
      conversationId: run.conversationId,
      runId: run.id,
      runtime: run.runtime,
      attempt,
      purpose: "summary",
      durationMs: this.now() - startedAt,
      count: fold.length,
      ...(u?.inputTokens !== undefined ? { inputTokens: u.inputTokens } : {}),
      ...(u?.outputTokens !== undefined ? { outputTokens: u.outputTokens } : {}),
    });
    return this.summaries.save({
      conversationId: run.conversationId,
      through: fold.at(-1)!,
      history,
      summary: text,
      runtime: run.runtime,
      model,
      runId: run.id,
    });
  }

  /**
   * The conversation's files, artifacts and cited sources for a fresh session (#45). Files only of the messages that
   * are the history now, or of the turn's own message — an edit or regenerate takes those of the cut part away
   * (review #106). Never breaks the run.
   */
  private referencesOf(conversationId: string, context: RunContext): ContextReferences {
    let artifacts: ContextReferences["artifacts"] = [];
    try {
      artifacts = this.artifacts
        .list(conversationId)
        .slice(0, REFERENCE_LIMIT)
        .map((a) => ({ id: a.id, title: a.title, kind: a.kind, version: a.latestVersion }));
    } catch {
      // none rather than no reply
    }
    let files: ContextReferences["files"] = [];
    try {
      const active = new Set(context.history.map((m) => m.id));
      if (context.inputMessageId) active.add(context.inputMessageId);
      files = (this.opts.contextFiles?.(conversationId) ?? [])
        .filter((f) => sentWithActive(f, (id) => active.has(id)))
        .slice(-REFERENCE_LIMIT)
        .map((f) => ({ id: f.id, name: f.name, kind: f.kind }));
    } catch {
      // none rather than no reply
    }
    let sources: ContextReferences["sources"] = [];
    try {
      // Only the sources the history cites are looked up (review #237 20차).
      const cited = citedSourceIds(context.history);
      const stored = this.opts.contextSources?.(conversationId, cited);
      if (stored) sources = citedSources(context.history, (id) => stored.get(id));
    } catch {
      // none rather than no reply
    }
    return { files, artifacts, sources };
  }

  private async openSession(
    run: RunRow,
    context: RunContext,
    live: Live,
    prepared: RunInstructions,
  ): Promise<{ session: RuntimeSession; sessionRowId: string; revision: number }> {
    const adapter = this.registry.get(run.runtime as RuntimeId)!;
    const conv = this.conversations.get(run.conversationId)!;
    const caps = adapter.capabilities();
    const { mcp, tools, instructions, docsKey } = prepared;
    this.db
      .update(runs)
      .set({ instructions: instructions.versions.join(",") })
      .where(eq(runs.id, run.id))
      .run();
    const summary = context.summary;
    const ctx: StartContext = {
      conversationId: run.conversationId,
      userId: run.userId,
      connectionId: run.connectionId ?? undefined,
      connectionVersion: run.connectionVersion ?? undefined,
      signal: live.abort.signal,
      // The server's history (#45: after the summary when there is one), public parts only — scrubbed again on the
      // way to the runtime: a secret registered after a message was stored (round 23).
      history: contextHistory(context.messages),
      ...(summary ? { summary: { text: summary.summary, throughMessageId: summary.throughMessageId } } : {}),
      references: this.referencesOf(run.conversationId, context),
      systemPrompt: instructions.text,
      model: run.model,
      effort: run.effort ?? undefined,
      tools,
    };
    if (mcp) {
      const { url } = await mcp.endpoint(); // a server that cannot start fails the run (no silent tool loss)
      if (live.settled || live.interruptRequested || this.stopping) throw new RunEndedError();
      ctx.mcp = {
        url,
        token: this.mcpTokens.issue({
          userId: run.userId,
          conversationId: run.conversationId,
          runId: run.id,
          ...(live.skills ? { skills: live.skills } : {}),
        }),
      };
    }
    // Resume only a session that reflects exactly this history (#45): the same runtime, the same connection (a
    // session lives in its connection's folder, #17), the conversation revision and last message it has seen, the
    // instructions it started with (runtimes keep their start prompt: a new date, mode or template version needs a
    // fresh session), and the summary its context started from (a new summary means the context reached its limit).
    // A model-only change resumes it only on a runtime that can switch models inside a session (`setModel`).
    // The checkpoint is the last message a runtime gets anything from: the server's own dividers (a switch, a
    // summary) written since are not part of what it knows, so they do not make a session stale.
    const lastSeen = context.history.findLast((m) => m.role !== "system")?.id ?? null;
    const sentHash = sha256(scrubKnown(instructions.text));
    const prev = !caps.canResume
      ? undefined
      : this.conversations.sessions(run.conversationId).find(
          (s) =>
            s.runtime === run.runtime &&
            s.createdAt > sessionCutoff(this.now()) && // past its limit it is being forgotten (#470, `retire`)
            (s.connectionId ?? null) === (run.connectionId ?? null) &&
            s.conversationRevision === conv.revision &&
            s.lastMessageId === lastSeen &&
            // Compared on the instructions as they would be sent now (#144 review 1): a value that became a known
            // secret since the session started changes them — that session (holding the raw value) is not resumed.
            s.instructionsHash === sentHash &&
            // The 내 지침 versions it started with (#144, spec §2): any change applies from the next turn on.
            (s.docVersions ?? NO_DOCS) === docsKey &&
            (s.summaryId ?? null) === (summary?.id ?? null) &&
            !s.trimmed &&
            (s.model === null || s.model === run.model || caps.canSwitchModelInSession),
        );
    // A cut context goes to a fresh session only; the session that holds the whole history is not used again.
    if (prev && context.trimmed) this.conversations.invalidateSession(prev.id);
    else if (prev) {
      let resumed: RuntimeSession | undefined;
      let exited: (() => Promise<void>) | undefined;
      try {
        resumed = await adapter.resume(prev.externalSessionId, {
          ...rescrub(ctx),
          sessionStarted: (_id, done) => void (exited = done),
        });
        if (prev.model !== null && prev.model !== run.model) {
          await resumed.setModel(run.model);
          this.conversations.setSessionModel(prev.id, run.model);
        }
        return { session: resumed, sessionRowId: prev.id, revision: conv.revision };
      } catch (e) {
        // Its process counts until it has really exited, like a failed start's: its records are not removed before (#470).
        exited = resumed?.exited?.bind(resumed) ?? exited;
        if (exited) live.exits.push(exited());
        if (resumed) await resumed.close().catch(() => {});
        // Gone, or the model could not be switched in it: a fresh session (any other failure fails the run).
        if (!(e instanceof SessionGoneError) && !resumed) throw e;
        this.conversations.invalidateSession(prev.id);
      }
    }
    // The run may have ended while resume() was pending (interrupt, delete, shutdown): open nothing new then.
    if (live.settled || live.interruptRequested || this.stopping) throw new RunEndedError();
    const session = await this.startTracked(adapter, rescrub(ctx), run, live);
    try {
      // The history may have changed (edit, delete) while the session was opening: then this fails.
      const row = this.conversations.saveSession({
        conversationId: run.conversationId,
        runtime: run.runtime,
        connectionId: run.connectionId,
        externalSessionId: session.externalSessionId,
        lastMessageId: lastSeen,
        conversationRevision: conv.revision,
        // The fingerprint of what this session really got (`rescrub` scrubbed it right before the start).
        instructionsHash: sha256(ctx.systemPrompt),
        docVersions: docsKey,
        model: run.model,
        summaryId: summary?.id ?? null,
        trimmed: context.trimmed,
        // The 내 지침 stale check in the row's own transaction (#144 review 2): a check that fails takes the row with
        // it — the session is then forgotten as one no row names (below), never left valid and unchecked.
        inTransaction: (saved) => this.opts.sessionSaved?.(saved),
      });
      // Items were left out of the documents (spec §2): said once, when the session that lacks them starts.
      if (prepared.dropped.user + prepared.dropped.memory > 0)
        this.emit(run.id, {
          type: "notice",
          level: "info",
          code: MEMORY_TRIMMED_CODE,
          message: MEMORY_TRIMMED_TEXT,
        });
      return { session, sessionRowId: row.id, revision: conv.revision };
    } catch (e) {
      if (session.exited) live.exits.push(session.exited());
      await session.close().catch(() => {});
      // No row names this session (deleted while it opened, or the row could not be written): it is never resumed
      // and nothing would find it again — its state is forgotten here, whatever the reason (#54).
      this.opts.forgetSession?.({
        conversationId: run.conversationId,
        runtime: run.runtime,
        connectionId: run.connectionId,
        userId: run.userId,
        externalSessionId: session.externalSessionId,
      });
      throw e;
    }
  }

  /**
   * `adapter.start` that never loses a session's state (#54): the adapter reports the id as soon as it exists; a start
   * that fails after that left state behind (Claude's note with the context, a Codex thread) — handed over to be
   * forgotten. (A crash in between is found by the start-up reconciliation.)
   */
  private async startTracked(
    adapter: RuntimeAdapter,
    ctx: StartContext,
    run: RunRow,
    live: Live,
  ): Promise<RuntimeSession> {
    let id: string | undefined;
    let exited: (() => Promise<void>) | undefined;
    try {
      return await adapter.start({
        ...ctx,
        sessionStarted: (x, done) => {
          id = x;
          exited = done;
        },
      });
    } catch (e) {
      // Its process (if any) counts until it has really exited: the conversation is not quiet before (#54).
      if (exited) live.exits.push(exited());
      if (id !== undefined)
        this.opts.forgetSession?.({
          conversationId: run.conversationId,
          runtime: run.runtime,
          connectionId: run.connectionId,
          userId: run.userId,
          externalSessionId: id,
        });
      throw e;
    }
  }

  private async execute(runId: string): Promise<void> {
    const run = this.get(runId);
    const live = this.live.get(runId);
    if (!run || !live || run.status !== "queued") return;
    if (live.interruptRequested) return this.settle(runId, "interrupted", null);
    this.db.update(runs).set({ status: "running" }).where(eq(runs.id, runId)).run();
    const messageId = run.assistantMessageId;
    this.conversations.updateMessage(messageId, { status: "streaming" });

    // History = active messages before the reply; the turn's input is the last user message.
    const all = this.conversations.messages(run.conversationId, { limit: 10_000 });
    const before = all.filter((m) => m.id !== messageId);
    const lastUser = [...before].reverse().find((m) => m.role === "user");
    // The turn's message: its text, then its attachment markers (#149) — a resumed session learns of the files only
    // here (the file list is in a fresh session's start context only).
    const userParts = lastUser?.parts as MessagePart[] | undefined;
    const attached = userParts ? attachmentLines(userParts) : [];
    const typed = userParts?.flatMap((p) => (p.type === "text" ? [scrubKnown(p.text)] : [])).join("\n");
    const inputText =
      typed !== undefined && attached.length
        ? [typed, attached.join("\n")].filter(Boolean).join("\n\n")
        : typed;
    // A meeting conversation's turn ends with the meeting's note (#273 stage ③, review R2): built only right before
    // the turn goes; here its largest size is kept in the context's budget.
    const meetingTurn =
      !!this.opts.meetingNote && this.conversations.get(run.conversationId)?.kind === "meeting";
    const sizedText = meetingTurn ? [inputText ?? "", MEETING_NOTE_RESERVE].join("\n\n") : (inputText ?? "");

    const parts = live.parts;
    let lastFlush = this.now();
    const flush = (force = false) => {
      if (live.settled || (!force && this.now() - lastFlush < this.flushMs)) return;
      lastFlush = this.now();
      // An answer with place lists: each save is their judgement's commit (#362 design v5 2.4).
      if (live.placeSlots.size) this.commitPlaces(run, live, "save");
      else this.conversations.updateMessage(messageId, { parts });
    };

    let outcome: { status: "done" | "interrupted" | "failed"; code: string | null } = {
      status: "done",
      code: null,
    };
    let advanced: string | undefined; // the session whose checkpoint is this reply
    try {
      // The instructions and documents a fresh session gets (#20, #144): their size comes off #45's budget.
      const prepared = this.instructionsFor({ ...run, skills: live.skills });
      // The context of a fresh session (#45): a summary may be written first (an attempt of its own).
      const context = await this.contextFor(
        run,
        live,
        before.filter((m) => m !== lastUser),
        { text: sizedText, messageId: lastUser?.id ?? null },
        prepared.docTokens,
      );
      if (live.settled) return;
      // One attempt = this session open + the turn below (#44).
      const attempt = nextAttempt(live);
      const { session, sessionRowId, revision } = await this.openSession(run, context, live, prepared);
      live.session = session;
      // Interrupted or deleted while the session was opening.
      if (live.settled) return void closeSession(live);
      if (live.interruptRequested) return this.settle(runId, "interrupted", null);
      // The meeting's note, made now from the masked transcript and its readability now (review R2): no await between
      // it and the turn — a value registered or the switch turned off while the session opened is in it.
      const note = meetingTurn
        ? this.opts.meetingNote?.({
            userId: run.userId,
            conversationId: run.conversationId,
            runId: run.id,
            skills: live.skills,
          })
        : undefined;
      // Scrubbed again right before it goes: a secret registered while the session was opening (round 24).
      const turn = session.turn({
        text: [scrubKnown(inputText ?? ""), ...(note ? [scrubKnown(note)] : [])].filter(Boolean).join("\n\n"),
        model: run.model,
        effort: run.effort ?? undefined,
      });
      live.turn = turn;
      // A title (#557) is asked for once the answer has begun.
      let titling = run.userMessageId !== null;
      for await (const ev of turn.events) {
        if (live.settled) break; // force-stopped or deleted: whatever arrives now is ignored
        if (titling && (ev.type === "tool_start" || (ev.type === "text_delta" && ev.text.trim()))) {
          titling = false;
          this.writeTitle(run, live, typed ?? "");
        }
        // Known secrets (round 23): text streams through a holdback scrubber, so a secret split across chunks
        // never goes out in pieces. What it holds stays held across tool events, usage and notices (round 24: a
        // key split by a tool call is still one key) and goes out only when the run ends.
        if (ev.type === "text_delta") {
          const text = live.scrub.text.push(ev.text);
          if (text) {
            const partIndex = appendText(parts, "text", text);
            this.emit(runId, { type: "delta", messageId, partIndex, text });
          }
          flush();
        } else if (ev.type === "reasoning_delta") {
          const text = live.scrub.reasoning.push(ev.text);
          if (text) appendText(parts, "reasoning", text); // stored, never streamed
        } else if (ev.type === "tool_start") {
          // Missing input/output become null: JSON would drop an undefined key and the stored part would no
          // longer match the schema. Known secrets, then secret-looking values, never leave the runtime (FR-3.4).
          const input = redactSecrets(this.withoutShown(run, ev.name, scrubKnownDeep(ev.input ?? null)));
          live.tools.set(ev.callId, { name: ev.name, startedAt: this.now() });
          parts.push({ type: "tool_call", id: ev.callId, name: ev.name, input });
          this.emit(runId, { type: "tool_start", messageId, callId: ev.callId, name: ev.name, input });
          flush(true);
        } else if (ev.type === "tool_end") {
          const extra = ev.isError ? { isError: true } : {};
          const call = takeCall(live.tools, ev.callId);
          const output = readRecorded(call?.name, redactSecrets(scrubKnownDeep(ev.output ?? null)));
          this.toolEnded(run, call, ev.isError === true);
          parts.push({ type: "tool_result", callId: ev.callId, output, ...extra });
          this.emit(runId, { type: "tool_end", messageId, callId: ev.callId, output, ...extra });
          // An artifact tool has written by now: its card shows while the reply goes on (#28).
          this.syncArtifactRefs(run, parts);
          this.syncFinanceTables(run, parts);
          // The places chosen (#429) are recorded by now: their list shows while the reply goes on (#362).
          this.syncPlaceLists(run, parts);
          flush(true);
        } else if (ev.type === "usage") {
          // The attempt's usage so far: replaces the attempt's earlier report, in memory and in storage (#44).
          const report = usageReport(ev);
          live.usage.set(attempt, report);
          this.recordUsage(run, live, attempt, report);
          this.emit(runId, {
            type: "usage",
            messageId,
            inputTokens: ev.inputTokens ?? 0,
            outputTokens: ev.outputTokens ?? 0,
            ...(ev.costUsd === undefined ? {} : { costUsd: ev.costUsd }),
          });
        } else if (ev.type === "notice") {
          this.emit(runId, ev);
        } else if (ev.type === "limit") {
          live.limitInfo = {
            ...(ev.resetsAt !== undefined ? { resetsAt: ev.resetsAt } : {}),
            ...(ev.retryAfterMs !== undefined ? { retryAfterMs: ev.retryAfterMs } : {}),
            ...(ev.modelFamily !== undefined ? { modelFamily: ev.modelFamily } : {}),
          };
          this.emit(runId, { type: "notice", level: "warn", code: ev.code, message: ev.message });
          outcome = { status: "failed", code: "usage_limit" };
        }
      }
      if (live.settled) return;
      this.releaseHeld(run, live);
      if (live.interruptRequested) outcome = { status: "interrupted", code: null };
      // The session now reflects this reply as well; otherwise it must not be resumed.
      if (outcome.status === "done") {
        this.conversations.touchSession(sessionRowId, messageId, revision);
        advanced = sessionRowId;
      } else this.conversations.invalidateSession(sessionRowId);
    } catch (e) {
      // Only interrupts we asked for count as "stopped"; any other error is a failure (spike #39). The error's
      // text is never kept: a fixed code goes to the browser, the log keeps the class name and code only.
      // An adapter's named failure (RuntimeFailure: runtime_auth, no_connection, runtime_policy) keeps its code.
      if (live.interruptRequested) outcome = { status: "interrupted", code: null };
      else {
        live.failure = e;
        if (e instanceof RuntimeFailure) outcome = { status: "failed", code: e.code };
        else {
          const c = classifyError(e, { code: "runtime_error", category: "runtime" });
          // A 4xx status on a runtime error is the provider's, not the browser's request: still a runtime error.
          outcome = { status: "failed", code: c.category === "client" ? "runtime_error" : c.code };
        }
      }
    }
    // A failure on a connection (expired credential, personal limit): its notices go out before the error (#17).
    if (outcome.status === "failed" && run.connectionId && !live.settled)
      for (const ev of this.opts.connections?.runFailed(
        run,
        outcome.code ?? "runtime_error",
        live.limitInfo ?? {},
      ) ?? [])
        this.emit(runId, ev);
    // A reply that finished on a connection ends its usage limit (#19).
    if (outcome.status === "done" && run.connectionId && !live.settled)
      this.opts.connections?.runSucceeded?.(run);
    this.settle(runId, outcome.status, outcome.code);
    // #280: its end could not be written, so the session may know text the stored answer lacks: never resumed.
    if (advanced && this.get(runId)?.status !== "done") this.conversations.invalidateSession(advanced);
  }
}

function safeJson(t: string): unknown {
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return null;
  }
}
