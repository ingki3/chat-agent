import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const now = sql`(unixepoch() * 1000)`;

/** Family accounts (PRD FR-1). Emails are unique and lower-cased by the service layer. */
export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
  role: text("role", { enum: ["admin", "member"] }).notNull(),
  passwordHash: text("password_hash"),
  mustChangePassword: integer("must_change_password", { mode: "boolean" }).notNull().default(false),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  /** What the user may use (runtimes, models, skills) — JSON, see `UserPermissions` in @agentlee/shared. */
  permissions: text("permissions", { mode: "json" })
    .$type<{ runtimes: string[]; models: "all" | string[]; skills: "all" | string[] }>()
    .notNull()
    .default(sql`'{"runtimes":["claude-code","codex"],"models":"all","skills":"all"}'`),
  /**
   * Superseded by `initial_defaults.runtime` (0015 copied it there); no longer read or written. Kept so the table is
   * not rebuilt (every user-owned table refers to it).
   */
  defaultRuntime: text("default_runtime"),
  /**
   * The admin's initial defaults for this user (#35, FR-12.4): `RuntimeDefaults` in @agentlee/shared. Used while
   * the user has saved none of their own. Null = the service default (Claude Code · Opus 5.5).
   */
  initialDefaults: text("initial_defaults", { mode: "json" }).$type<unknown>(),
  /** The user's own defaults (FR-12.1·12.3), saved from settings; null = none saved yet. */
  defaults: text("defaults", { mode: "json" }).$type<unknown>(),
  /** Youth account (PRD NFR 청소년): its runs get the youth safety and learning-support instructions. */
  youth: integer("youth", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at").notNull().default(now),
  updatedAt: integer("updated_at").notNull().default(now),
});

/** Login sessions. `id` stores a hash of the cookie token, never the token itself. */
export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull().default(now),
    expiresAt: integer("expires_at").notNull(),
    lastSeenAt: integer("last_seen_at").notNull().default(now),
  },
  (t) => [index("sessions_user_idx").on(t.userId)],
);

/** Key/value service settings. Secret values are stored encrypted (see crypto/secrets.ts). */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  encrypted: integer("encrypted", { mode: "boolean" }).notNull().default(false),
  updatedAt: integer("updated_at").notNull().default(now),
});

/**
 * Conversations (#11). The server owns the history (PRD D8); runtime sessions only process it.
 * `revision` goes up whenever history is rewritten (edit / regenerate).
 */
export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    /** "auto" titles may be replaced by a generated one; "user" titles are never touched. */
    titleSource: text("title_source", { enum: ["auto", "user"] })
      .notNull()
      .default("auto"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    kind: text("kind", { enum: ["normal", "schedule", "fork", "meeting"] })
      .notNull()
      .default("normal"),
    forkedFrom: text("forked_from"),
    lastRuntime: text("last_runtime"),
    revision: integer("revision").notNull().default(0),
    /** "자료 조사 모드" toggle (FR-5.5): runs in this conversation get the research instructions (#20). */
    researchMode: integer("research_mode", { mode: "boolean" }).notNull().default(false),
    /**
     * What the next message is answered with (#19, `ChatSettings`): set at creation from the user's defaults (FR-12.6
     * fallback applied) and changed only by the chip, so a change of the defaults never reaches an existing
     * conversation (FR-12.5). Null runtime: none was usable yet — the first message resolves it again.
     */
    runtime: text("runtime"),
    model: text("model"),
    effort: text("effort"),
    useShared: integer("use_shared", { mode: "boolean" }).notNull().default(false),
    /** `{ runtime, model }` JSON while the "기본값을 쓸 수 없어 ○○로 시작했어요" notice has not been shown yet. */
    fallbackNotice: text("fallback_notice", { mode: "json" }).$type<{
      runtime: string;
      model: string;
      limitedUntil?: number;
    }>(),
    /** Next message sequence number (per conversation, monotonically increasing). */
    nextSeq: integer("next_seq").notNull().default(1),
    /**
     * A schedule's result conversation (#56, FR-8.3): when a run left a result (or a failure) the owner has not
     * looked at yet — the sidebar's "새 결과". Cleared when the owner opens the conversation.
     */
    newResultAt: integer("new_result_at"),
    /** The result (or failure) message that "새 결과" is about: the page marks it seen once that message is shown. */
    newResultMessageId: text("new_result_message_id"),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [index("conversations_owner_updated_idx").on(t.ownerId, t.updatedAt)],
);

/**
 * Messages. Only `active` messages form the current history; edit / regenerate deactivates the edited message
 * and everything after it (kept as earlier versions) and links the new message via `replaces`.
 */
export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    role: text("role", { enum: ["user", "assistant", "system"] }).notNull(),
    /** MessagePart[] (@agentlee/shared), reasoning parts included — filtered on the way out. */
    parts: text("parts", { mode: "json" }).$type<unknown[]>().notNull(),
    /** Text of the public parts only, for search (reasoning never becomes searchable). */
    searchText: text("search_text").notNull().default(""),
    runtime: text("runtime"),
    model: text("model"),
    effort: text("effort"),
    connectionId: text("connection_id"),
    status: text("status", { enum: ["pending", "streaming", "complete", "stopped", "error"] })
      .notNull()
      .default("complete"),
    revision: integer("revision").notNull(),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    replaces: text("replaces"),
    supersededBy: text("superseded_by"),
    /** Conversation revision in which this message stopped being part of the history. */
    archivedAtRevision: integer("archived_at_revision"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("messages_conversation_seq_idx").on(t.conversationId, t.seq),
    index("messages_conversation_active_idx").on(t.conversationId, t.active, t.seq),
  ],
);

/** A runtime's own session for a conversation, and how much of the history it has seen (#45 checks it). */
export const runtimeSessions = sqliteTable(
  "runtime_sessions",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runtime: text("runtime").notNull(),
    connectionId: text("connection_id"),
    externalSessionId: text("external_session_id").notNull(),
    /** Last message the runtime has seen, and the conversation revision at that point. */
    lastMessageId: text("last_message_id"),
    conversationRevision: integer("conversation_revision").notNull(),
    /**
     * Fingerprint of the system instructions the session was started with (#20). A session is resumed only with
     * the same instructions — runtimes keep the start prompt, so a changed one needs a fresh session.
     */
    instructionsHash: text("instructions_hash"),
    /**
     * The model the session answers with now (#45): a model-only change resumes it with `setModel` when the runtime
     * can, otherwise it needs a fresh session. Null for sessions from before #45 (taken as the run's model).
     */
    model: text("model"),
    /**
     * The conversation summary the session was started with (#45, `conversation_summaries`), null for none. Resumed
     * only while that is still the conversation's current summary: a new one means the context reached its limit.
     */
    summaryId: text("summary_id"),
    /**
     * Its context was cut to fit (#45: a summary failed or the context overflowed): it never holds the full history,
     * so it is never resumed.
     */
    trimmed: integer("trimmed", { mode: "boolean" }).notNull().default(false),
    invalidated: integer("invalidated", { mode: "boolean" }).notNull().default(false),
    /**
     * The 내 지침 document versions the session was started with (#144, docs/memory-spec.md §2): JSON
     * `{ "<document id>": <version> }`, canonical (keys sorted). Resumed only with the same versions; the deletion
     * linkage (§10.5) finds the sessions started with a version that held a removed item by it. Null before #144.
     */
    docVersions: text("doc_versions"),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [index("runtime_sessions_conversation_idx").on(t.conversationId)],
);

/**
 * Summaries of the earlier part of a conversation (#45, PRD FR-3.6): written when the history a fresh session would
 * get reaches the model's context limit ratio, then reused for every fresh session while it still covers the same
 * messages. It covers the active user/assistant messages up to `throughSeq` (`coveredHash` is their ids, so an edit
 * or regenerate before that point makes it stale). The text is model output: known secrets are scrubbed on write.
 */
export const conversationSummaries = sqliteTable(
  "conversation_summaries",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    /** The last message it covers, and its seq. */
    throughMessageId: text("through_message_id").notNull(),
    throughSeq: integer("through_seq").notNull(),
    /** SHA-256 of the ids of the covered messages, in order. */
    coveredHash: text("covered_hash").notNull(),
    summary: text("summary").notNull(),
    /** Who wrote it, and in which run (its usage is recorded with purpose `summary`). */
    runtime: text("runtime").notNull(),
    model: text("model").notNull(),
    runId: text("run_id"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("conversation_summaries_conversation_idx").on(t.conversationId, t.throughSeq)],
);

/**
 * One generation of an assistant reply (#12). At most one queued/running run per conversation. Survives
 * restarts: a run left queued/running at startup is marked failed ("서버 재시작으로 중단").
 */
export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The user message that started it (null for "다시 생성"). */
    userMessageId: text("user_message_id"),
    assistantMessageId: text("assistant_message_id").notNull(),
    status: text("status", { enum: ["queued", "running", "done", "interrupted", "failed"] }).notNull(),
    errorCode: text("error_code"),
    runtime: text("runtime").notNull(),
    model: text("model").notNull(),
    effort: text("effort"),
    /** Instruction template versions the run used, e.g. `common@1,youth@1` (#20); null until its session opens. */
    instructions: text("instructions"),
    /** The runtime connection the run uses (#17); null for runtimes without connections (FakeRuntime). */
    connectionId: text("connection_id"),
    /**
     * The connection's credential version the run was accepted with (#17): the run uses exactly that credential,
     * and only a failure of the still-current version marks the connection expired.
     */
    connectionVersion: integer("connection_version"),
    /**
     * The user asked for the family shared connection (`useShared`), e.g. confirming the "personal connection
     * reached its limit — continue on the shared one?" notice. Kept on the run it applied to (#17).
     */
    useShared: integer("use_shared", { mode: "boolean" }).notNull().default(false),
    /** Client `Idempotency-Key`: the same key from the same user returns the same run. */
    idempotencyKey: text("idempotency_key"),
    /**
     * The "앞부분을 요약했어요" divider written for this run's summary (#45): taken out of the history again when the
     * run ends without having stored its summary (failed, stopped before it ran, recovered after a restart).
     */
    summaryDividerId: text("summary_divider_id"),
    /** Next event sequence number (SSE id). */
    nextEventSeq: integer("next_event_seq").notNull().default(1),
    createdAt: integer("created_at").notNull().default(now),
    endedAt: integer("ended_at"),
  },
  (t) => [
    index("runs_conversation_idx").on(t.conversationId, t.status),
    uniqueIndex("runs_user_idempotency_idx").on(t.userId, t.idempotencyKey),
  ],
);

/** Stream events of a run, kept for replay (`Last-Event-ID`) until an hour after the run ends. */
export const runEvents = sqliteTable(
  "run_events",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** StreamEvent (@agentlee/shared). */
    data: text("data", { mode: "json" }).$type<unknown>().notNull(),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq] })],
);

/**
 * Recent errors for the admin screen (#46, FR-10.4) — the same policy as the logs: IDs, codes and route patterns
 * only, never an error message, prompt, tool input/output or SDK text. Trimmed to the newest rows by ErrorLog.
 * No foreign keys: an entry outlives the conversation it mentions, but it holds nothing from it.
 */
export const errorLog = sqliteTable(
  "error_log",
  {
    id: integer("id").primaryKey(),
    at: integer("at").notNull(),
    /** Where it happened: an HTTP request, a run, or a tool call inside a run. */
    source: text("source", { enum: ["http", "run", "tool"] }).notNull(),
    /** Sanitised code (`runtime_error`, `usage_limit`, `internal_error`, …). */
    code: text("code").notNull(),
    category: text("category").notNull(),
    userId: text("user_id"),
    conversationId: text("conversation_id"),
    runId: text("run_id"),
    runtime: text("runtime"),
    tool: text("tool"),
    /** `METHOD /route/:pattern` for HTTP errors. */
    route: text("route"),
    statusCode: integer("status_code"),
  },
  (t) => [index("error_log_at_idx").on(t.at)],
);

/**
 * In-app notifications (#34, FR-13.3) — the 🔔 inbox, and the push queue at the same time: `pushState` says what
 * happens with the device push. Rows outlive a restart, so pushes held for quiet hours are still sent afterwards.
 * - `queued`: to be pushed now (also what a push interrupted by a restart goes back to)
 * - `held`: quiet hours — pushed as one bundle when they end
 * - `sending` → `sent` (or `unsent`: no device took it); `cancelled`: permission gone at send time (hidden)
 * `refKind`/`refId` name the resource the notification is about; access to it is re-checked before every push
 * and every inbox read.
 */
export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    url: text("url").notNull(),
    refKind: text("ref_kind"),
    refId: text("ref_id"),
    pushState: text("push_state", {
      enum: ["queued", "held", "sending", "sent", "unsent", "cancelled"],
    }).notNull(),
    createdAt: integer("created_at").notNull(),
    readAt: integer("read_at"),
    /**
     * The publishing point's own key (#56): a second publish with the same key is the first one (a schedule run's
     * notification, a schedule's connection warning for one occurrence) — exactly once across a crash.
     */
    dedupeKey: text("dedupe_key"),
  },
  (t) => [
    index("notifications_user_created_idx").on(t.userId, t.createdAt),
    index("notifications_push_state_idx").on(t.pushState, t.userId),
    uniqueIndex("notifications_dedupe_idx").on(t.dedupeKey),
  ],
);

/**
 * A device that receives web push (#34). Bound to the account *and* the login session that registered it:
 * logging out, a password change elsewhere, deactivation or an expired session removes it (FK cascade).
 * The endpoint is a bearer capability: it is stored encrypted (with keys) and found again by its hash.
 */
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    endpointHash: text("endpoint_hash").notNull().unique(),
    /** Encrypted JSON `{ endpoint, keys: { p256dh, auth } }` (AAD `push:<id>`). */
    secret: text("secret").notNull(),
    label: text("label").notNull(),
    createdAt: integer("created_at").notNull(),
    lastSentAt: integer("last_sent_at"),
  },
  (t) => [index("push_subscriptions_user_idx").on(t.userId)],
);

/** Per-user notification settings (FR-12.8): quiet hours in the user's time zone ("HH:MM", null = off). */
export const notificationPrefs = sqliteTable("notification_prefs", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  quietStart: text("quiet_start"),
  quietEnd: text("quiet_end"),
  timeZone: text("time_zone").notNull().default("Asia/Seoul"),
  /** 기억 정리 (#146, spec §8): "기억 제안 대기" and "기억 자동 반영" notifications — the user may turn each off. */
  memoryProposals: integer("memory_proposals", { mode: "boolean" }).notNull().default(true),
  memoryApplied: integer("memory_applied", { mode: "boolean" }).notNull().default(true),
  /** 기억 정리 실패 (#188): the user's own round failed at its last attempt. */
  memoryFailed: integer("memory_failed", { mode: "boolean" }).notNull().default(true),
  /** 깊이 조사 (#211): "완료" and "실패·중지" notifications — the user may turn each off. */
  researchDone: integer("research_done", { mode: "boolean" }).notNull().default(true),
  researchFailed: integer("research_failed", { mode: "boolean" }).notNull().default(true),
  /** 영상 생성 (#238 stage 3): "완성" and "실패" notifications — the user may turn each off. */
  videoDone: integer("video_done", { mode: "boolean" }).notNull().default(true),
  videoFailed: integer("video_failed", { mode: "boolean" }).notNull().default(true),
  /** 멀티미디어 합성 (#238 stage 4): "완성" and "실패" notifications — the user may turn each off. */
  composeDone: integer("compose_done", { mode: "boolean" }).notNull().default(true),
  composeFailed: integer("compose_failed", { mode: "boolean" }).notNull().default(true),
  /** 회의록 모드 (#273 stage ④): "회의록 완성" and "회의록 실패" notifications (on unless off). */
  meetingDone: integer("meeting_done", { mode: "boolean" }).notNull().default(true),
  meetingFailed: integer("meeting_failed", { mode: "boolean" }).notNull().default(true),
  /** Revision (#188 review 9): +1 on every write; every response carries it. */
  rev: integer("rev").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * Per-session push generation (#34). Turning a device off (or removing it from another device) bumps it, and it
 * is part of the session tag every registration must carry — so a re-registration that started before the "off"
 * (a service worker request still in flight) is refused when it arrives. Gone with the session.
 */
export const pushSessionState = sqliteTable("push_session_state", {
  sessionId: text("session_id")
    .primaryKey()
    .references(() => sessions.id, { onDelete: "cascade" }),
  generation: integer("generation").notNull().default(0),
});

/**
 * Runtime connections (#17, PRD D2 / FR-11): runtime × auth type × scope.
 * - `shared`: registered by an admin, API key only, used by the family members the admin allows.
 * - `personal`: one user's own (`ownerId`); API key or subscription. A subscription is never shared, and its scope
 *   cannot be changed. A Claude subscription is allowed on an admin's own account only.
 * `secret` is the credential encrypted with the master key (AES-256-GCM, AAD `connection:<id>`); it is never
 * returned by any API — `hint` (last 4 characters) is all the UI sees. Disconnecting keeps the row (history refers
 * to it) but wipes the secret and sets `disconnectedAt`.
 * Only `passed` connections are offered or used; a runtime auth failure marks the connection `expired`.
 */
export const connections = sqliteTable(
  "connections",
  {
    id: text("id").primaryKey(),
    runtime: text("runtime").notNull(),
    authType: text("auth_type", { enum: ["api_key", "subscription"] }).notNull(),
    scope: text("scope", { enum: ["shared", "personal"] }).notNull(),
    /** The user a personal connection belongs to; null for shared connections. */
    ownerId: text("owner_id").references(() => users.id, { onDelete: "cascade" }),
    /** Who registered it (the owner, or an admin on the owner's behalf). */
    createdBy: text("created_by"),
    label: text("label").notNull(),
    secret: text("secret"),
    /**
     * Goes up whenever the stored credential changes — replaced by a person (new key, new login) or refreshed by the
     * server (a ChatGPT login's tokens, #18). Runs and tests are bound to the version they used.
     */
    credentialVersion: integer("credential_version").notNull().default(1),
    /**
     * The version at which a person last replaced the credential. Refreshes keep it: a run or test bound to any
     * version from here on still uses this credential, one bound to an older version never does.
     */
    credentialBaseVersion: integer("credential_base_version").notNull().default(1),
    hint: text("hint"),
    /** The signed-in account's email (ChatGPT login) — shown instead of a hint; never logged. */
    accountEmail: text("account_email"),
    status: text("status", { enum: ["untested", "passed", "failed", "expired"] })
      .notNull()
      .default("untested"),
    lastTestAt: integer("last_test_at"),
    /**
     * Fixed code of the last test's outcome (`ok`, `test_no_stream`, `runtime_auth`, …) — never runtime text. While
     * `status` is `expired` it is the sign-in a run was refused with, and `lastTestAt` stays of the test before.
     */
    lastTestCode: text("last_test_code"),
    disconnectedAt: integer("disconnected_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("connections_owner_idx").on(t.ownerId),
    index("connections_scope_runtime_idx").on(t.scope, t.runtime),
  ],
);

/**
 * Usage limits of a connection (#19, FR-9.2, FR-12.6), one row per scope (`ConnectionLimit` in @agentlee/shared:
 * `all`, `family:<name>`, `model:<id>`). New conversations do not start on a model a limit covers until `until`.
 * The connection's status stays `passed` (a limit is not an expiry). `recorded_at`: when the provider refused it —
 * only a reply that *started* after it (on a model in its scope), a passed test started after it, or a new
 * credential ends it early; an older run finishing late proves nothing.
 */
export const connectionLimits = sqliteTable(
  "connection_limits",
  {
    connectionId: text("connection_id")
      .notNull()
      .references(() => connections.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(),
    until: integer("until").notNull(),
    recordedAt: integer("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.connectionId, t.scope] })],
);

/**
 * What a user may use, per runtime (#17, PRD FR-1.6 / FR-11): the runtime itself, its models and effort values,
 * and whether personal and shared connections are allowed. Without a row the user's `permissions` apply
 * (runtime and model lists), with every effort and both kinds of connection allowed.
 */
export const runtimePolicies = sqliteTable(
  "runtime_policies",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runtime: text("runtime").notNull(),
    allowed: integer("allowed", { mode: "boolean" }).notNull().default(true),
    models: text("models", { mode: "json" })
      .$type<"all" | string[]>()
      .notNull()
      .default(sql`'"all"'`),
    efforts: text("efforts", { mode: "json" })
      .$type<"all" | string[]>()
      .notNull()
      .default(sql`'"all"'`),
    allowPersonal: integer("allow_personal", { mode: "boolean" }).notNull().default(true),
    allowShared: integer("allow_shared", { mode: "boolean" }).notNull().default(true),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.runtime] })],
);

/**
 * Usage records (#44, PRD FR-9): one row per run attempt — tokens, raw cost and request count, never content.
 * Keyed on (`run_id`, `attempt`): every usage event of the same attempt updates the same row (the last report
 * wins, see `RuntimeEvent` "usage"), so reconnects, duplicate events and a stop cannot add a second row.
 * - `run_id`: the run (`runs.id`) for purposes that run in a conversation; for `connection_test` the test's own
 *   id (there is no run row). No foreign keys on run, conversation or connection: usage outlives a deleted
 *   conversation or a disconnected connection (the FR-9.3 totals must not shrink).
 * - Token columns and `cost_usd` are NULL when the runtime did not report them (not 0).
 * - `cost_usd` is the runtime's own figure (Claude reports one); it is kept for reference only.
 * - Cost (#32, FR-9.1·9.2): `auth_type` is the connection's way of signing in when the row was first written (NULL
 *   without a connection; `unknown` when the row names a connection that cannot be found — e.g. rows from before
 *   0013 whose connection is gone). Only `api_key` rows are costed: `price_version` pins the price table version used
 *   when the row was first written, and `priced_cost_micros` is the cost from that version in integer micro-USD
 *   (1e-6 USD, so sums and threshold comparisons are exact) — a later price edit makes a new version and never
 *   rewrites these. NULL cost on an `api_key` row = no price ("미제공"); `unknown` rows count as 미제공 too.
 *   Subscription rows count requests and tokens only (no version, no cost).
 */
export const usageRecords = sqliteTable(
  "usage_records",
  {
    id: integer("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Null for purposes outside a conversation (connection tests). */
    conversationId: text("conversation_id"),
    runId: text("run_id").notNull(),
    /** 1, 2, … within the run: one session open + turn sent for the same reply (see runs.ts `Live.attempt`). */
    attempt: integer("attempt").notNull(),
    runtime: text("runtime").notNull(),
    model: text("model").notNull(),
    connectionId: text("connection_id"),
    purpose: text("purpose", {
      enum: [
        "chat",
        "schedule",
        "title",
        "summary",
        "connection_test",
        "dreaming",
        "research",
        "discussion",
        "media",
        "meeting_translation",
        "next",
      ],
    }).notNull(),
    /** All input tokens, cached ones included (as the adapter contract reports them). */
    inputTokens: integer("input_tokens"),
    outputTokens: integer("output_tokens"),
    cacheReadTokens: integer("cache_read_tokens"),
    cacheWriteTokens: integer("cache_write_tokens"),
    costUsd: real("cost_usd"),
    /** Requests sent to the runtime in this attempt: one turn = 1. */
    requestCount: integer("request_count").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** The connection's auth type at the first write (#32); NULL without a connection, `unknown` if not found. */
    authType: text("auth_type", { enum: ["api_key", "subscription", "unknown"] }),
    /** Price table version the row is costed with (#32); set once, at the first write. API key rows only. */
    priceVersion: integer("price_version"),
    /**
     * Cost from `price_version` (#32) in integer micro-USD. NULL = not costed (subscription, no connection) or no
     * price ("미제공").
     */
    pricedCostMicros: integer("priced_cost_micros"),
    /**
     * 미디어 생성 (#238): the call's reserved upper bound (integer micro-USD), written before the paid request. While
     * `priced_cost_micros` is NULL (no cost reported yet, or never) the daily media budget counts this instead.
     */
    estimatedCostMicros: integer("estimated_cost_micros"),
    /** 미디어 생성 (#238): OpenRouter's generation id (`gen-…`, from the 2xx answer), to look its cost up later. */
    mediaGenerationId: text("media_generation_id"),
    /**
     * 미디어 생성 (#238): where the row's cost stands — `pending_send` (#248: a speech piece reserved, its request
     * not sent yet — never billed; released when the call stops, and by the start-up recovery), `reserved` (sent, no
     * answer yet), `awaiting_cost` (answered, the cost not reported yet: looked up again later), `settled`,
     * `unconfirmed` (it can never be confirmed: no id, an unknown outcome, or the lookups gave up), `video_job` (#238
     * stage 3: an approved video job's bound — its job (`video_jobs.usage_key`) settles it or makes it `unconfirmed`;
     * the start-up recovery and the late-cost settler leave it alone). NULL for every other purpose. A plain text
     * column (no CHECK): a new state needs no migration.
     */
    mediaSettlement: text("media_settlement", {
      enum: ["pending_send", "reserved", "awaiting_cost", "settled", "unconfirmed", "video_job"],
    }),
    /** Cost lookups after the call (the background settler's backoff). */
    mediaSettleTries: integer("media_settle_tries"),
  },
  (t) => [
    uniqueIndex("usage_records_run_attempt_idx").on(t.runId, t.attempt),
    index("usage_records_user_created_idx").on(t.userId, t.createdAt),
    index("usage_records_created_idx").on(t.createdAt),
  ],
);

/**
 * One model's prices in a price table (#32): USD per million tokens as decimal strings (at most 6 decimals, never
 * floats — the cost is computed exactly from them). NULL = not provided ("미제공").
 */
export type ModelPriceRow = {
  runtime: string;
  model: string;
  input: string | null;
  output: string | null;
  cacheRead: string | null;
  cacheWrite: string | null;
};

/**
 * Model price table (#32, FR-9.1): every admin edit adds a new version; versions are never changed or deleted, so
 * a usage row's `price_version` always finds the prices it was costed with. The current table = highest version.
 */
export const priceTables = sqliteTable("price_tables", {
  version: integer("version").primaryKey(),
  prices: text("prices", { mode: "json" }).$type<ModelPriceRow[]>().notNull(),
  /** The admin who saved it (no foreign key: the version outlives the account). */
  createdBy: text("created_by"),
  createdAt: integer("created_at").notNull(),
});

/**
 * Web material a run looked at (#50, PRD FR-5.1·5.2): fetched pages (`page`, with the readable text the citation
 * check of #25 compares quotes against) and search results (`search`: title, link and snippet only — leads, not
 * evidence, so no body). Scoped to the conversation and its owner; gone with the conversation. `runId` names the
 * run that produced it (no foreign key: run rows are trimmed independently and the id is only a pointer).
 */
export const sources = sqliteTable(
  "sources",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    kind: text("kind", { enum: ["page", "search"] }).notNull(),
    /** What produced it: `web_fetch`, a search provider (`google-news`, `duckduckgo`) or a skill name. */
    provider: text("provider").notNull(),
    /** URL asked for (pages) or the result link (search). */
    url: text("url").notNull(),
    /** Where the page really came from after redirects (pages only). */
    finalUrl: text("final_url"),
    title: text("title").notNull(),
    site: text("site").notNull(),
    /** Publication time as ISO 8601 when the page or the result says so. */
    publishedAt: text("published_at"),
    fetchedAt: integer("fetched_at").notNull(),
    contentType: text("content_type"),
    /** SHA-256 (hex) of `body`. */
    bodyHash: text("body_hash"),
    /** Readable text of the page (bounded); null for search results. */
    body: text("body"),
    /** True when the page had more text than was kept. */
    truncated: integer("truncated", { mode: "boolean" }).notNull().default(false),
    /** Search results: the snippet the provider showed. */
    snippet: text("snippet"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [
    index("sources_conversation_idx").on(t.conversationId, t.createdAt),
    index("sources_conversation_url_idx").on(t.conversationId, t.url),
    // #234: a conversation's newest rows of one user, in rowid order (`sources_list`) — no sort, no body read.
    index("sources_conversation_user_idx").on(t.conversationId, t.userId),
  ],
);

/**
 * Artifacts (#27, PRD FR-6): one row per artifact, owned by the user of the run that made it and scoped to that
 * run's conversation (gone with the conversation or the user). `messageId` is the assistant message of that run
 * (cleared if the message row goes); `runId` is a pointer only, like `sources.run_id`. `latestVersion` is the
 * newest row of `artifact_versions`.
 */
export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
    runId: text("run_id"),
    kind: text("kind", {
      enum: ["html", "svg", "markdown", "code", "chart", "table", "document"],
    }).notNull(),
    title: text("title").notNull(),
    /** `code` kind: the latest version's language (each version keeps its own). */
    language: text("language"),
    latestVersion: integer("latest_version").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("artifacts_conversation_idx").on(t.conversationId, t.createdAt)],
);

/**
 * Versions of an artifact — immutable: rows are only ever inserted (a revert inserts a copy). `content` is the
 * text served (html, svg, markdown, code) or the canonical JSON (chart, table, document); `contentHash` is its
 * SHA-256.
 */
export const artifactVersions = sqliteTable(
  "artifact_versions",
  {
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    title: text("title").notNull(),
    /** `code` kind: this version's language (download name, revert). */
    language: text("language"),
    content: text("content").notNull(),
    contentHash: text("content_hash").notNull(),
    bytes: integer("bytes").notNull(),
    runId: text("run_id"),
    revertedFrom: integer("reverted_from"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.artifactId, t.version] })],
);

/**
 * The table and chart versions one `finance_chart` call stored together (#306): written by the call itself, in the
 * same SQLite transaction as the two versions (all three or none), so the answer draws a chart above a table only for
 * the exact pair the finance tool computed from one data set — never a pairing inferred from the runtime's report.
 * One row per call (its table artifact is new each time); its two cards never take the user away from the chat.
 * `inlineChart`: the chart is drawn in the answer (price lines, comparisons, candles — not financials bars, which
 * stay cards only). Gone with either artifact.
 */
export const financeChartPairs = sqliteTable(
  "finance_chart_pairs",
  {
    runId: text("run_id").notNull(),
    tableId: text("table_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    tableVersion: integer("table_version").notNull(),
    chartId: text("chart_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    chartVersion: integer("chart_version").notNull(),
    inlineChart: integer("inline_chart", { mode: "boolean" }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.tableId] }),
    index("finance_chart_pairs_chart_idx").on(t.chartId),
  ],
);

/**
 * What the finance tools returned for one answer (#30): sources, numbers and identifiers. **No longer written or
 * read** (#185): the finance note is due only when the answer itself called a finance tool, so the conversation-wide
 * carry-over this table fed is gone. The table and its old rows stay (gone with their message, still rescrubbed) so
 * that a rollback to an older release finds the table it writes to; a later migration may drop it
 * (docs/decisions/sources.md).
 */
export const financeResults = sqliteTable(
  "finance_results",
  {
    messageId: text("message_id")
      .primaryKey()
      .references(() => messages.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    evidence: text("evidence", { mode: "json" }).$type<unknown>().notNull(),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [index("finance_results_conversation_idx").on(t.conversationId)],
);

/**
 * Citations registered with the `cite` tool (#25, PRD FR-5.2): numbered per run (`[n]` of that answer), checked
 * against the stored page text when they are made. Written by the server only — the citation note at the end of
 * the run is built from these rows, not from what a runtime reports. `sourceId` is null for an unknown source
 * (another conversation's or user's id is never kept). Gone with the conversation.
 */
export const citations = sqliteTable(
  "citations",
  {
    id: text("id").primaryKey(),
    /** The run's token scope (a connection test's run has no `runs` row, so no foreign key). */
    runId: text("run_id").notNull(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    n: integer("n").notNull(),
    sourceId: text("source_id"),
    status: text("status", {
      enum: ["verified", "snippet_not_found", "fetch_failed", "unknown_source"],
    }).notNull(),
    /** The snippet as the model sent it (bounded), normalised form for de-duplication. */
    snippet: text("snippet").notNull(),
    snippetKey: text("snippet_key").notNull(),
    /** Verified: the passage as it stands in the stored page text. */
    quote: text("quote"),
    /** A file citation (#48, `file_cite`): the cited upload (then `source_id` is null). */
    fileId: text("file_id"),
    /** A verified file citation: where the passage is (`FileLocator` JSON). */
    locator: text("locator"),
    /**
     * The snippet is the model's whole input, compared and kept uncut (#186 review 3차) — only such a row's number is
     * carried over to a later answer. Rows from before (cut at the old limit before masking) are false: never carried.
     */
    complete: integer("complete", { mode: "boolean" }).notNull().default(false),
    /**
     * A verified file citation (#186 review 4차): SHA-256 of the cited unit as it was verified — its whole text and
     * its marks (`unitHashOf`). A later answer's carried number is verified only while the unit at that place is
     * still exactly this; the viewer claims the range exact on the same condition.
     */
    unitHash: text("unit_hash"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("citations_run_n_idx").on(t.runId, t.n)],
);

/**
 * Uploaded files (#22, PRD FR-4.1·4.2·4.6): one row per file of a conversation, owned by its uploader. The bytes
 * are at `files/<user_id>/<conversation_id>/<id>` under DATA_DIR — server-generated ids only, never the user's
 * name (files/store.ts). `messageId` is the user message it was sent with (null while it is only in the composer;
 * cleared if that message row goes). `kind` and `mediaType` are what the server detected (extension and content
 * agree), never what the browser said. `name` is the user's file name, shown and used for downloads only.
 */
export const files = sqliteTable(
  "files",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    messageId: text("message_id").references(() => messages.id, { onDelete: "set null" }),
    /** The client's id for the upload (a UUID, unique per user): cancelling by it works before the file id is known. */
    uploadId: text("upload_id"),
    name: text("name").notNull(),
    kind: text("kind", {
      enum: [
        "pdf",
        "hwp",
        "hwpx",
        "docx",
        "xlsx",
        "pptx",
        "csv",
        "txt",
        "md",
        "png",
        "jpg",
        "webp",
        "m4a",
        "aac",
        "mp3",
        "wav",
        "mp4",
      ],
    }).notNull(),
    mediaType: text("media_type").notNull(),
    bytes: integer("bytes").notNull(),
    /** SHA-256 (hex) of the stored bytes. */
    sha256: text("sha256").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("files_conversation_idx").on(t.conversationId, t.createdAt),
    uniqueIndex("files_user_upload_idx").on(t.userId, t.uploadId),
  ],
);

/**
 * 답변 안 출처 이미지 (#307): a file of the conversation that is a web picture's checked, re-encoded copy — the
 * persistent mark that it came from the web (`image_generate` never sends it on as a reference, a youth viewer of a
 * share never gets it, a fork keeps the mark), with what its answer shows next to it: the answer's figure number,
 * the caption, the source page and site, and the copy's size. Written in the same transaction as the file's row
 * (files/store.ts `addGenerated` `commit`); goes with the file. The picture's own address is never kept.
 */
export const webImages = sqliteTable("web_images", {
  fileId: text("file_id")
    .primaryKey()
    .references(() => files.id, { onDelete: "cascade" }),
  /** The answer's figure number (`[그림 N]`, 1–9). */
  figure: integer("figure").notNull(),
  caption: text("caption").notNull(),
  site: text("site").notNull(),
  /** The page the picture came with (a page read in the answer, or an image search result's page). */
  pageUrl: text("page_url").notNull(),
  width: integer("width").notNull(),
  height: integer("height").notNull(),
  createdAt: integer("created_at").notNull(),
});

/**
 * Cancelled uploads that have not arrived (review #102 7차): `DELETE /api/uploads/:uploadId` came before (or during)
 * the upload, so the upload is refused when it comes — also after a restart. A record goes when it is resolved (the
 * upload came and was refused) or after 6 hours; a user has at most 100 at a time (files/store.ts).
 */
export const uploadCancellations = sqliteTable(
  "upload_cancellations",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    uploadId: text("upload_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.userId, t.uploadId] }),
    index("upload_cancellations_created_idx").on(t.createdAt),
  ],
);

/**
 * Schedules (#33, PRD FR-8.2): what to run (prompt, skills, runtime·model·effort checked like the chip's change)
 * and when (`type` with `date`/`time`/`weekdays`/`cron`, in `time_zone`). `next_run_at` is the engine's persistent
 * state: the next regular occurrence not yet turned into a run (null: a finished one-off). The UI is #55.
 */
export const schedules = sqliteTable(
  "schedules",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    prompt: text("prompt").notNull(),
    type: text("type", { enum: ["once", "daily", "weekdays", "weekly", "cron"] }).notNull(),
    /** once: the local date "YYYY-MM-DD". */
    date: text("date"),
    /** once/daily/weekdays/weekly: the local time "HH:MM". */
    time: text("time"),
    /** weekly: JSON array of weekday numbers (0 = Sunday). */
    weekdays: text("weekdays", { mode: "json" }).$type<number[]>(),
    /** cron: the 5-field expression. */
    cron: text("cron"),
    timeZone: text("time_zone").notNull().default("Asia/Seoul"),
    /** Skill names the run may use (JSON array). */
    skills: text("skills", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    notify: integer("notify", { mode: "boolean" }).notNull().default(true),
    runtime: text("runtime").notNull(),
    model: text("model").notNull(),
    effort: text("effort"),
    useShared: integer("use_shared", { mode: "boolean" }).notNull().default(false),
    paused: integer("paused", { mode: "boolean" }).notNull().default(false),
    /** The schedule's own result conversation (#56). */
    conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "set null" }),
    nextRunAt: integer("next_run_at"),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [
    index("schedules_owner_idx").on(t.ownerId, t.createdAt),
    index("schedules_next_run_idx").on(t.nextRunAt),
  ],
);

/**
 * One run of a schedule (#33, FR-8.6·8.7). `run_key` is unique: `<schedule id>@<scheduled ms>` for an occurrence
 * (regular or the one missed catch-up), `<schedule id>@manual:<ms>` for "바로 실행" — the same occurrence can never
 * become two runs, whoever inserts it. Status: pending → running → succeeded / failed, or skipped at once (overlap).
 * A failed first attempt goes back to pending with `retry_at` (2 minutes later); `attempts` counts starts, a crash
 * included. `outcome`, `result_saved_at` and `notified_at` mark the handler's steps, so a restart resumes after
 * the last finished one.
 */
export const scheduleRuns = sqliteTable(
  "schedule_runs",
  {
    id: text("id").primaryKey(),
    scheduleId: text("schedule_id")
      .notNull()
      .references(() => schedules.id, { onDelete: "cascade" }),
    runKey: text("run_key").notNull(),
    trigger: text("trigger", { enum: ["regular", "missed", "manual"] }).notNull(),
    scheduledAt: integer("scheduled_at").notNull(),
    status: text("status", { enum: ["pending", "running", "succeeded", "failed", "skipped"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    retryAt: integer("retry_at"),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    /** The execute step's result (set before the result is saved). */
    outcome: text("outcome", { enum: ["succeeded", "failed"] }),
    errorCode: text("error_code"),
    /** The handler's references: where its output is (execute) and where it saved the result (saveResult). */
    outputRef: text("output_ref"),
    resultRef: text("result_ref"),
    resultSavedAt: integer("result_saved_at"),
    notifiedAt: integer("notified_at"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [
    uniqueIndex("schedule_runs_key_idx").on(t.runKey),
    index("schedule_runs_schedule_idx").on(t.scheduleId, t.scheduledAt),
    index("schedule_runs_status_idx").on(t.status),
  ],
);

/**
 * One attempt of a schedule run in its result conversation (#56): the turn the attempt started there — written in the
 * same transaction as its messages (RunManager.begin's `prepare`), so a crash at any point leaves either both or
 * neither. The first attempt posts the prompt as a user message; the retry regenerates that attempt's reply. No
 * foreign keys on the conversation side: the row stays when the conversation is deleted (the run's cost, #55).
 */
export const scheduleAttempts = sqliteTable(
  "schedule_attempts",
  {
    scheduleRunId: text("schedule_run_id")
      .notNull()
      .references(() => scheduleRuns.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    conversationId: text("conversation_id").notNull(),
    userMessageId: text("user_message_id"),
    assistantMessageId: text("assistant_message_id").notNull(),
    /** The conversation run (`runs.id`): set right after it was begun (the cost query also finds it by its reply). */
    chatRunId: text("chat_run_id"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.scheduleRunId, t.attempt] })],
);

/**
 * The result a schedule run left in its conversation (#56, FR-8.3·8.6): the reply (success) or the failure message,
 * stored once per run — `saveResult` finds this row and returns it again after a crash.
 */
export const scheduleResults = sqliteTable("schedule_results", {
  scheduleRunId: text("schedule_run_id")
    .primaryKey()
    .references(() => scheduleRuns.id, { onDelete: "cascade" }),
  conversationId: text("conversation_id"),
  messageId: text("message_id"),
  createdAt: integer("created_at").notNull(),
});

/**
 * A schedule proposed in a conversation (#55, FR-8.1): the `schedule_create` tool stores what it proposes here and
 * the reply shows it as a confirmation card. Nothing runs from this table: the schedule is created only when its
 * owner confirms the card (their own session, the same checks as `POST /api/schedules`), once — `schedule_id` then
 * names it. `timing` is the validated `ScheduleTiming` JSON.
 */
export const scheduleProposals = sqliteTable(
  "schedule_proposals",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    name: text("name").notNull(),
    prompt: text("prompt").notNull(),
    timing: text("timing", { mode: "json" }).notNull(),
    timeZone: text("time_zone").notNull(),
    skills: text("skills", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    notify: integer("notify", { mode: "boolean" }).notNull().default(true),
    status: text("status", { enum: ["proposed", "confirmed", "dismissed"] })
      .notNull()
      .default("proposed"),
    scheduleId: text("schedule_id").references(() => schedules.id, { onDelete: "set null" }),
    createdAt: integer("created_at").notNull().default(now),
    updatedAt: integer("updated_at").notNull().default(now),
  },
  (t) => [index("schedule_proposals_conversation_idx").on(t.conversationId)],
);

/**
 * 관심 종목 (#31) — **removed in #187; the table is retained for rollback compatibility only.** No code reads or
 * writes it (no route, store or tool). It stays so that rolling the code back to a pre-#187 release (by hand or the
 * release script's automatic rollback) finds the table that release reads and rescrubs. To be dropped by a migration
 * in a later release, once a rollback to pre-#187 code is no longer needed (docs/ops.md §30.3).
 */
export const watchlistItems = sqliteTable(
  "watchlist_items",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    market: text("market", { enum: ["KR", "US"] }).notNull(),
    symbol: text("symbol").notNull(),
    name: text("name"),
    createdAt: integer("created_at").notNull().default(now),
  },
  (t) => [uniqueIndex("watchlist_items_user_symbol_idx").on(t.userId, t.market, t.symbol)],
);

/**
 * Text extraction of an upload (#48): one row per file, `pending` until the sandboxed extractor ran. Rows and
 * segments go with their file (cascade). Written by `FileExtracts` only.
 */
export const fileExtracts = sqliteTable("file_extracts", {
  fileId: text("file_id")
    .primaryKey()
    .references(() => files.id, { onDelete: "cascade" }),
  status: text("status", { enum: ["pending", "ok", "failed"] }).notNull(),
  /** Why it failed (`EXTRACT_CODES`); null otherwise. */
  code: text("code"),
  ocr: text("ocr", { enum: ["none", "done", "partial", "unavailable"] })
    .notNull()
    .default("none"),
  /** Pages, slides, sheets … of the file; null when not known. */
  units: integer("units"),
  segments: integer("segments").notNull().default(0),
  characters: integer("characters").notNull().default(0),
  truncated: integer("truncated", { mode: "boolean" }).notNull().default(false),
  /** Some unit ends early (`file_segments.ends_early`): for display — the rule itself reads the units. */
  endedEarly: integer("ended_early", { mode: "boolean" }).notNull().default(false),
  /** The extractor version that wrote the row (a newer one extracts again). */
  extractor: text("extractor").notNull(),
  /** Attempts so far (a server that died mid-extraction retries it a bounded number of times). */
  attempts: integer("attempts").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

/** The extracted text of a file, one unit per row (page, slide, paragraph, table row, sheet row, run of lines). */
export const fileSegments = sqliteTable(
  "file_segments",
  {
    fileId: text("file_id")
      .notNull()
      .references(() => files.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** The unit's number in the file's natural order (`file_read` ranges over it). */
    unit: integer("unit").notNull(),
    /** `UnitLocator` JSON (kind and fields; the sheet name of an XLSX row). */
    locator: text("locator").notNull(),
    text: text("text").notNull(),
    /** Finer places inside `text`: `[start, end, fields]` JSON (line boxes, cells, OCR words); null when none. */
    marks: text("marks"),
    /**
     * A known secret across two marks was scrubbed out of `text` (files/scrub.ts): the marks are gone and only the
     * unit's own locator is true — nothing finer (box, range, line) may be claimed.
     */
    approximate: integer("approximate", { mode: "boolean" }).notNull().default(false),
    /**
     * The stored copy has a gap: cut for display after scrubbing (`text` or the sheet name), or next to text the
     * extractor left out (HWP hidden units, #23) — never joined on read; a later secret extracts the file again.
     */
    cut: integer("cut", { mode: "boolean" }).notNull().default(false),
    /** Text the extractor did not take follows right after this unit: the cut-off-secret rule applies here only. */
    endsEarly: integer("ends_early", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [primaryKey({ columns: [t.fileId, t.seq] }), index("file_segments_unit_idx").on(t.fileId, t.unit)],
);

/**
 * Family shares (#29, PRD FR-14): one row per share of a conversation or an artifact (`item_kind`, `item_id` — no
 * foreign key, the item is one of two tables; shares go with their item in the conversation's delete hook). The
 * owner is the item's owner. `audience` `family` reaches every active family account but the owner; `users` the
 * accounts in `share_targets`. `revoked_at` set: the share is off (kept so its owner sees what it was). Who may see
 * what is computed by the one projection function (shares/projection.ts) — never read these rows elsewhere.
 */
export const shares = sqliteTable(
  "shares",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    itemKind: text("item_kind", { enum: ["conversation", "artifact"] }).notNull(),
    itemId: text("item_id").notNull(),
    /** The conversation the item belongs to (the item itself for a conversation share). */
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    audience: text("audience", { enum: ["family", "users"] }).notNull(),
    mode: text("mode", { enum: ["live", "snapshot"] }).notNull(),
    /** Snapshot of a conversation: "이 메시지까지" — the last message shared. */
    boundaryMessageId: text("boundary_message_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    index("shares_item_idx").on(t.itemKind, t.itemId),
    index("shares_conversation_idx").on(t.conversationId),
    index("shares_owner_idx").on(t.ownerId, t.createdAt),
  ],
);

/** The chosen family accounts of a `users` share (#29). */
export const shareTargets = sqliteTable(
  "share_targets",
  {
    shareId: text("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.shareId, t.userId] }), index("share_targets_user_idx").on(t.userId)],
);

/**
 * The immutable list of a snapshot share (#29, FR-14.3 / decision #3), computed once when the share is made and only
 * ever inserted: `message` (id, revision), `file` (id, digest = sha256), `artifact_version` (artifact id, version),
 * `citation` (id, digest = sha256 of its quote) and `source` (id, digest = body hash). The projection reads these
 * and nothing else for a snapshot: a later edit, upload, version or citation is not in it, so it is 403.
 */
export const shareSnapshots = sqliteTable(
  "share_snapshots",
  {
    shareId: text("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    itemType: text("item_type", {
      enum: ["message", "file", "artifact_version", "citation", "source"],
    }).notNull(),
    itemId: text("item_id").notNull(),
    /** Message revision, artifact version; 0 where the item has none. */
    revision: integer("revision").notNull().default(0),
    /** A hash pinning the content (file sha256, quote or page-body hash); null where none applies. */
    digest: text("digest"),
  },
  (t) => [primaryKey({ columns: [t.shareId, t.itemType, t.itemId, t.revision] })],
);

/**
 * Read receipts (#52, FR-14.6): when each account a share reaches first and last opened it (`GET /api/shares/:id/view`
 * as a viewer, through the projection). The owner sees, per account it reaches now, whether and when it was opened.
 * Gone with the share or the account.
 */
export const shareViews = sqliteTable(
  "share_views",
  {
    shareId: text("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    firstViewedAt: integer("first_viewed_at").notNull(),
    lastViewedAt: integer("last_viewed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.shareId, t.userId] }), index("share_views_user_idx").on(t.userId)],
);

/**
 * A viewer's choice to be notified of new results of a shared schedule-result conversation (#52, FR-8.8). Off unless
 * chosen. Only a result inside that viewer's projection notifies them, with the fixed shared body (FR-13.5).
 */
export const shareSubscriptions = sqliteTable(
  "share_subscriptions",
  {
    shareId: text("share_id")
      .notNull()
      .references(() => shares.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    notifyResults: integer("notify_results", { mode: "boolean" }).notNull().default(false),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.shareId, t.userId] })],
);

/**
 * "이어서 대화하기" (#52, FR-14.3·14.4): a copy of what a share showed, made into a conversation of the person it was
 * shared with. `conversationId` is the copy (the fork goes with it); the source columns are plain ids, no foreign
 * key — the original may be deleted, the copy stays (#54: "포크 사본은 남음"). Provenance for #54's cascade.
 */
export const forks = sqliteTable(
  "forks",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    shareId: text("share_id").notNull(),
    sourceConversationId: text("source_conversation_id").notNull(),
    sourceItemKind: text("source_item_kind", { enum: ["conversation", "artifact"] }).notNull(),
    sourceItemId: text("source_item_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    index("forks_conversation_idx").on(t.conversationId),
    index("forks_source_idx").on(t.sourceConversationId),
  ],
);

/** Each item a fork copied: the original's id and the copy's (new rows owned by the forker), by type (#52). */
export const forkItems = sqliteTable(
  "fork_items",
  {
    forkId: text("fork_id")
      .notNull()
      .references(() => forks.id, { onDelete: "cascade" }),
    itemType: text("item_type", { enum: ["message", "file", "artifact", "source"] }).notNull(),
    sourceId: text("source_id").notNull(),
    copyId: text("copy_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.forkId, t.itemType, t.sourceId] }),
    index("fork_items_source_idx").on(t.itemType, t.sourceId),
  ],
);

/**
 * Deletion work left after a conversation's rows are gone (#54), each retried until it is verified done
 * (conversations/purge.ts):
 * - `runtime_session`: what a runtime keeps of one of its sessions on disk (Claude's session files, Codex's thread in
 *   CODEX_HOME — `RuntimeAdapter.forget`), once no process of the conversation runs any more;
 * - `conversation_files`: the conversation's upload folder `files/<user>/<conversation>/`, until it is gone.
 * Written in the delete transaction itself (or before a one-off session's state could be orphaned), so a crash at any
 * point leaves either the conversation (nothing deleted yet) or these rows — resumed at the next start. Ids only, no
 * content, no foreign keys: the conversation, the connection or even the user may be gone when a row is worked off.
 */
export const deletionJobs = sqliteTable(
  "deletion_jobs",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: ["runtime_session", "conversation_files"] }).notNull(),
    /** The deleted conversation ("" for a session the start-up reconciliation found without one). */
    conversationId: text("conversation_id").notNull(),
    /** The folder owner: the conversation's owner (`runtimes/<connection>/<user>/`, `files/<user>/…`). */
    userId: text("user_id").notNull(),
    runtime: text("runtime"),
    connectionId: text("connection_id"),
    externalSessionId: text("external_session_id"),
    attempts: integer("attempts").notNull().default(0),
    /** Not before this time (backoff after a failed attempt). */
    nextAt: integer("next_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("deletion_jobs_session_idx").on(t.runtime, t.connectionId, t.userId, t.externalSessionId),
    index("deletion_jobs_next_idx").on(t.nextAt),
  ],
);

/**
 * 내 지침 (#144, PRD FR-16, docs/memory-spec.md §1): one row per document. A user's own documents (`owner_id` = the
 * user: per-account `agent` the admin writes, `soul` / `user` / `memory` the user writes) and the system ones
 * (`owner_id` null, fixed ids `system:agent` — the family-wide AGENT — and `system:soul` — the default SOUL). The
 * content lives in the versions; `version` is the current one (0 = none saved yet).
 */
export const memoryDocuments = sqliteTable(
  "memory_documents",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["agent", "soul", "user", "memory"] }).notNull(),
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("memory_documents_owner_kind_idx").on(t.ownerId, t.kind)],
);

/**
 * Items of `USER.md` / `MEMORY.md` (spec §1): one line each, with a server-chosen id that stays the same while the
 * line does. An item's text never changes (an edited line is a new item that replaces it); it is kept while a version
 * names it, and removed — from every version too — by the deletion linkage (§10).
 */
export const memoryItems = sqliteTable(
  "memory_items",
  {
    id: text("id").primaryKey(),
    documentId: text("document_id")
      .notNull()
      .references(() => memoryDocuments.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    author: text("author", { enum: ["user", "tool", "dreaming"] }).notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("memory_items_document_idx").on(t.documentId)],
);

/**
 * Where an item came from (spec §3): a user message and its revision. Items the user wrote have none. The deletion
 * linkage looks items up by message and by conversation.
 */
export const memoryItemSources = sqliteTable(
  "memory_item_sources",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => memoryItems.id, { onDelete: "cascade" }),
    messageId: text("message_id").notNull(),
    revision: integer("revision").notNull(),
    conversationId: text("conversation_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.itemId, t.messageId] }),
    index("memory_item_sources_message_idx").on(t.messageId),
    index("memory_item_sources_conversation_idx").on(t.conversationId),
  ],
);

/**
 * Every saved version of a document (spec §1, FR-16.3): its full content, and for a list document the ids of its items
 * in order (their sources are the items'). A restore makes a new version from an old one. The deletion linkage edits
 * old versions in place (number kept, the removed items' lines gone) so a restore never brings them back.
 */
export const memoryVersions = sqliteTable(
  "memory_versions",
  {
    documentId: text("document_id")
      .notNull()
      .references(() => memoryDocuments.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    author: text("author", { enum: ["user", "admin", "tool", "dreaming", "deletion"] }).notNull(),
    /** Who saved it (user or admin id); null for the server's own (deletion linkage). */
    actorId: text("actor_id"),
    prevVersion: integer("prev_version"),
    restoredFrom: integer("restored_from"),
    content: text("content").notNull(),
    /** List documents: JSON array of item ids, in order. Null for free text. */
    itemIds: text("item_ids", { mode: "json" }).$type<string[]>(),
    /**
     * When the deletion linkage last took items out of this version (§10.2), null if never. A session found to have
     * started with such a version — one still opening while the linkage ran — is forgotten too (§10.5).
     */
    unlinkedAt: integer("unlinked_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.documentId, t.version] })],
);

/**
 * The user setting "기억 반영 방식" (#145, PRD FR-16.7, docs/memory-spec.md §5): one per user, for the conversation tool
 * and Dreaming (#146) alike. No row = the default, `review` (검토 후 반영).
 */
export const memoryPrefs = sqliteTable("memory_prefs", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  applyMode: text("apply_mode", { enum: ["review", "auto"] })
    .notNull()
    .default("review"),
  /** Revision (#188 review 9): +1 on every write; every response carries it. */
  rev: integer("rev").notNull().default(0),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * A `memory_propose` call (#145, spec §5): one bundle of decisions — the in-chat card. `base` holds, per list document
 * kind, the version the bundle is pinned to (a change by anyone else expires it); `applied` the versions before and
 * after what the bundle itself applied (되돌리기). Owned by the conversation's owner; goes with the conversation.
 */
export const memoryProposals = sqliteTable(
  "memory_proposals",
  {
    id: text("id").primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The conversation of a `memory_propose` card; null for a Dreaming bundle (#146 — it has none). */
    conversationId: text("conversation_id").references(() => conversations.id, { onDelete: "cascade" }),
    /** The run that made it: the conversation run (`runs.id`), or the Dreaming run (`dreaming_runs.id`). */
    runId: text("run_id").notNull(),
    /** Who proposed it (#146): the conversation tool's card, or a Dreaming run's bundle (설정 → 내 지침 → 제안). */
    origin: text("origin", { enum: ["tool", "dreaming"] })
      .notNull()
      .default("tool"),
    mode: text("mode", { enum: ["review", "auto"] }).notNull(),
    /**
     * Why decisions wait for the card in auto mode: a sensitive category, the run had read outside content, or
     * (Dreaming) a source message that itself reads like an instruction to the assistant (pasted text, spec §3.5).
     */
    forced: text("forced", { enum: ["sensitive", "external", "suspicious"] }),
    /** `{ user?: n, memory?: n }` — the pinned base version per document kind. */
    base: text("base", { mode: "json" }).$type<Partial<Record<"user" | "memory", number>>>().notNull(),
    /** `{ user?: { before, after }, memory?: … }` — what this bundle applied, for 되돌리기. */
    applied: text("applied", { mode: "json" })
      .$type<Partial<Record<"user" | "memory", { before: number; after: number }>>>()
      .notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    index("memory_proposals_conversation_idx").on(t.conversationId),
    index("memory_proposals_owner_idx").on(t.ownerId),
  ],
);

/**
 * One decision of a bundle (spec §4 형식): add a line, or replace / delete an item. `text` and `before` are the new and
 * the old line (scrubbed); `sources` the user messages it came from (spec §3) — checked when made and again right
 * before it is applied. When a source or a target source leaves the active history, the row is deleted (§10.3).
 */
export const memoryProposalDecisions = sqliteTable(
  "memory_proposal_decisions",
  {
    proposalId: text("proposal_id")
      .notNull()
      .references(() => memoryProposals.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    doc: text("doc", { enum: ["user", "memory"] }).notNull(),
    /** `merge` is Dreaming's only (#146): the items of `merge_ids` become the one line `text`. */
    action: text("action", { enum: ["add", "replace", "delete", "merge"] }).notNull(),
    itemId: text("item_id"),
    /** A merge's items (JSON array of item ids, in document order); null otherwise. */
    mergeIds: text("merge_ids", { mode: "json" }).$type<string[]>(),
    text: text("text"),
    before: text("before"),
    /** JSON `[{ messageId, revision, conversationId }]`. */
    sources: text("sources", { mode: "json" })
      .$type<{ messageId: string; revision: number; conversationId: string }[]>()
      .notNull(),
    /**
     * The sources of the item a replace / delete targets, as they were when proposed: `before` is that item's text,
     * so deleting one of them takes the decision with it (spec §10.3), whichever conversation the card is in.
     */
    targetSources: text("target_sources", { mode: "json" })
      .$type<{ messageId: string; revision: number; conversationId: string }[]>()
      .notNull()
      .default([]),
    sensitive: integer("sensitive", { mode: "boolean" }).notNull().default(false),
    status: text("status", {
      enum: ["pending", "accepted", "applied", "rejected", "expired", "dropped", "undone"],
    }).notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.proposalId, t.idx] })],
);

/**
 * 기억 정리 processing sequence (#146, docs/memory-spec.md §6): every user message gets, when its revision becomes
 * part of the active history (it is inserted active — an edit inserts a new revision), the next number of its
 * conversation owner's own counter — one line across all of the user's conversations, distinct even at the same
 * instant. Written by the `messages_memory_seq` trigger (migration 0031), so no save path can forget it; goes with
 * the message.
 */
export const memoryMessageSeq = sqliteTable(
  "memory_message_seq",
  {
    messageId: text("message_id")
      .primaryKey()
      .references(() => messages.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("memory_message_seq_user_idx").on(t.userId, t.seq)],
);

/** The last processing sequence number given per user (never reused, even when its message is deleted). */
export const memorySeqCounters = sqliteTable("memory_seq_counters", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  last: integer("last").notNull(),
});

/**
 * 기억 정리 per user (#146, #188, spec §6·§7·§9): the user's own settings — on/off (no row = off; the server writes
 * `enabled` explicitly, the column default is from #146), the time (HH:MM, Asia/Seoul), the connection·model (one the
 * admin allowed) and the cleanup prompt (null = the default) — plus the checkpoint (the processing sequence of the last
 * **new** message a run included — it never decreases), and since when the user's rounds were paused (deactivated,
 * turned off): when they resume, a checkpoint older than 7 days moves to 7 days ago. 0033 moved the admin's former
 * system-wide time, connection and model here.
 */
export const dreamingUsers = sqliteTable("dreaming_users", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  time: text("time").notNull().default("03:00"),
  runtime: text("runtime"),
  connectionId: text("connection_id"),
  model: text("model"),
  /** The user's own editable part of the prompt (null: the default — the last admin version, or the built-in one). */
  prompt: text("prompt"),
  promptUpdatedAt: integer("prompt_updated_at"),
  /**
   * The settings' revision (#188 review 9): +1 on every write of the switch, time, connection·model or prompt, in the
   * same statement. Every response carries it, so a page keeps the newest it has seen (no client clocks).
   */
  rev: integer("rev").notNull().default(0),
  checkpoint: integer("checkpoint").notNull().default(0),
  /** When the checkpoint last moved (null: never — a first run counts like a resume). */
  checkpointAt: integer("checkpoint_at"),
  pausedAt: integer("paused_at"),
  updatedAt: integer("updated_at").notNull(),
});

/**
 * One user's 기억 정리 round of one day (Asia/Seoul date, spec §6): when it is due (`next_at`), how often it waited for
 * a running answer (at most 6 × 10 minutes) and how many attempts it started (a failure is tried once more 30 minutes
 * later). `state`: waiting → running → done / failed / skipped; `missed` = its time passed while the round could not
 * start (turned on later that day). Past midnight a waiting round is dropped (`expired`).
 */
export const dreamingDays = sqliteTable(
  "dreaming_days",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    state: text("state", {
      enum: ["waiting", "running", "done", "failed", "skipped", "missed", "expired", "paused"],
    }).notNull(),
    trigger: text("trigger", { enum: ["regular", "catchup", "manual"] }).notNull(),
    scheduledAt: integer("scheduled_at").notNull(),
    nextAt: integer("next_at").notNull(),
    deferrals: integer("deferrals").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.date] }), index("dreaming_days_next_idx").on(t.state, t.nextAt)],
);

/**
 * Every 기억 정리 attempt (#146) — what the user's `DREAMS.md` lists and the admin's status shows: **counts, times and
 * the result only**, never an item's or a message's text (spec §10.4). `idem_key` = `dreaming:<user>:<date>:<attempt>`
 * (unique: a restart never runs or applies an attempt twice). A preview (미리 실행) is recorded too (`trigger`
 * `preview`) but changes nothing.
 */
export const dreamingRuns = sqliteTable(
  "dreaming_runs",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    date: text("date").notNull(),
    attempt: integer("attempt").notNull(),
    idemKey: text("idem_key").notNull(),
    trigger: text("trigger", { enum: ["regular", "catchup", "retry", "manual", "preview"] }).notNull(),
    status: text("status", {
      enum: ["running", "applied", "proposed", "refused", "unchanged", "skipped", "failed"],
    }).notNull(),
    /** Why it was skipped or failed (fixed codes), null otherwise. */
    code: text("code"),
    /** `DreamingCounts` (@agentlee/shared): numbers only. */
    counts: text("counts", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    runtime: text("runtime"),
    model: text("model"),
    connectionId: text("connection_id"),
    promptVersion: integer("prompt_version"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
  },
  (t) => [
    uniqueIndex("dreaming_runs_idem_idx").on(t.idemKey),
    index("dreaming_runs_user_idx").on(t.userId, t.startedAt),
  ],
);

/**
 * The re-processing queue (#146, spec §5·§6): source messages of an expired Dreaming bundle (and the input a run could
 * not give a document that had a bundle waiting for review), for that document. Taken first by the next run; never
 * moves the checkpoint. Goes with the message (and is dropped when it leaves the active history, spec §10.3).
 */
export const dreamingQueue = sqliteTable(
  "dreaming_queue",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    doc: text("doc", { enum: ["user", "memory"] }).notNull(),
    addedAt: integer("added_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.messageId, t.doc] })],
);

/**
 * The admin's cleanup prompt of #146 (FR-16.6): the editable part only — the output format, the forbidden rules and
 * the validation are fixed in code. One row per saved version. Since #188 no one saves new versions: the newest is the
 * **default** prompt of every user who has not written their own (`dreaming_users.prompt`).
 */
export const dreamingPrompts = sqliteTable("dreaming_prompts", {
  version: integer("version").primaryKey(),
  content: text("content").notNull(),
  authorId: text("author_id"),
  restoredFrom: integer("restored_from"),
  createdAt: integer("created_at").notNull(),
});

/**
 * Cloudflare Access sync (#36, PRD FR-15.2): one row per sync of the managed policy's include-email list. `pending` =
 * the app's users changed and Access has not been brought in line yet; `applying` = a write to Cloudflare is under way
 * (a start-up finding one means the process stopped mid-write: it becomes `failed` / `interrupted`, and the retry
 * checks the live list first — an earlier write that did land is recognised, never repeated); `applied`; `failed`
 * (with a fixed code; `retry_at` = when a rate-limited write is tried again by itself). At most one row is open
 * (pending, applying or failed) at a time. Emails only — never a token or a header.
 */
export const accessSyncs = sqliteTable(
  "access_syncs",
  {
    id: text("id").primaryKey(),
    status: text("status", { enum: ["pending", "applying", "applied", "failed"] }).notNull(),
    /** Why the sync was needed (fixed codes: user_created, email_changed, deactivated, …). */
    reasons: text("reasons", { mode: "json" }).$type<string[]>().notNull(),
    /** `auto` = written through the Cloudflare API; `manual` = the admin said they changed it in the dashboard. */
    mode: text("mode", { enum: ["auto", "manual"] }),
    /** The policy revision the admin confirmed in the preview (a write happens only on that revision). */
    baseRevision: text("base_revision"),
    /** The email list being written (sorted), and what it adds and removes against the live list. */
    finalEmails: text("final_emails", { mode: "json" }).$type<string[]>(),
    added: text("added", { mode: "json" }).$type<string[]>(),
    removed: text("removed", { mode: "json" }).$type<string[]>(),
    /** Fixed failure code (`cf_rate_limited`, `cf_unavailable`, `access_revision_changed`, `interrupted`, …). */
    errorCode: text("error_code"),
    attempts: integer("attempts").notNull().default(0),
    retryAt: integer("retry_at"),
    /** The admin who confirmed the write: a retry (the automatic one too) writes only while they still are one. */
    confirmedBy: text("confirmed_by"),
    /**
     * A write of this sync was sent to Cloudflare (set just before the PUT). Only then may a retry accept a live list
     * that already equals `final` at another revision as its own landed write.
     */
    writeSent: integer("write_sent", { mode: "boolean" }).notNull().default(false),
    /**
     * Bumped by every change of the row. A write that awaited Cloudflare saves its outcome only if the row is still the
     * generation it started from (compare-and-set) — a row another request completed or replaced is never overwritten,
     * and an automatic-retry timer runs only for the generation it was armed for.
     */
    generation: integer("generation").notNull().default(0),
    /** Access-session revocation of each removed email: `revoked` / `unavailable` / `failed`. */
    revokes: text("revokes", { mode: "json" }).$type<{ email: string; result: string }[]>(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    appliedAt: integer("applied_at"),
  },
  (t) => [index("access_syncs_status_idx").on(t.status, t.updatedAt)],
);

/**
 * The admin's own email change (#36, PRD FR-15.7), one step at a time: `pending` (requested — the new email is part of
 * the wanted Access list) → `added` (an applied sync holds it) → verified from the admin's existing session through
 * Access with the new email, which switches the account in one transaction → `switched` → `done` once an applied sync
 * no longer holds the old one. `cancelled` from pending/added. Until `switched` the account keeps the old email, so a
 * failure or a restart at any step leaves the admin signing in as before.
 */
export const adminEmailChanges = sqliteTable(
  "admin_email_changes",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    oldEmail: text("old_email").notNull(),
    newEmail: text("new_email").notNull(),
    state: text("state", { enum: ["pending", "added", "switched", "done", "cancelled"] }).notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    switchedAt: integer("switched_at"),
  },
  (t) => [index("admin_email_changes_state_idx").on(t.state)],
);

/**
 * Public links to one artifact version (#204, PRD FR-14.7 v0.7): `/artifact/<token>` opens that version to anyone
 * with the link, without Access or an app login. The token (32 random bytes, base64url) is shown once at creation;
 * only its SHA-256 is stored (`token_hash`). The version is fixed at creation (later edits never show). A link is
 * dead once `expires_at` passes, `disabled_at` is set (owner, admin, or the owner's deactivation), or its artifact —
 * with its conversation or its owner — is deleted (foreign keys). Views are counted; no IP, user agent or referrer.
 */
export const publicLinks = sqliteTable(
  "public_links",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    artifactId: text("artifact_id")
      .notNull()
      .references(() => artifacts.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    disabledAt: integer("disabled_at"),
    viewCount: integer("view_count").notNull().default(0),
    lastViewedAt: integer("last_viewed_at"),
  },
  (t) => [
    index("public_links_owner_idx").on(t.ownerId, t.createdAt),
    index("public_links_artifact_idx").on(t.artifactId),
  ],
);

/**
 * 깊이 조사 jobs (#211, PRD FR-17, docs/decisions/deep-research.md): one per research card of a conversation, owned by
 * the conversation's owner. The checkpoint is this row — the plan, the stage, each sub-question's state and its
 * verified notes (`state`, JSON) — written after every step, so a restart resumes a job from its last finished step (or
 * fails it when its 30-minute deadline has passed). `deadline_at` is wall-clock: time the server was down counts.
 * `active_ms`: active time used before approval (planning), taken off the cap.
 */
export const researchJobs = sqliteTable(
  "research_jobs",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The assistant message holding the card (`research` part). */
    messageId: text("message_id").notNull(),
    status: text("status", {
      enum: [
        "planning",
        "clarifying",
        "awaiting_approval",
        "researching",
        "writing",
        "done",
        "failed",
        "stopped",
        "cancelled",
      ],
    }).notNull(),
    backend: text("backend").notNull().default("claude"),
    /** What the job is (#665): a 깊이 조사 (every row from before), or a 토론 — its plan and checkpoint are its own. */
    kind: text("kind", { enum: ["research", "discussion"] })
      .notNull()
      .default("research"),
    question: text("question").notNull(),
    /** The ids of the files sent with the question (the job's attachments). JSON array. */
    fileIds: text("file_ids").notNull().default("[]"),
    clarifyQuestion: text("clarify_question"),
    clarifyAnswer: text("clarify_answer"),
    /** JSON `ResearchPlan` (a 토론's: `DiscussionPlan`), once written. */
    plan: text("plan"),
    /** JSON checkpoint (research/store.ts `JobState`; a 토론's: `DiscussionState`). */
    state: text("state").notNull().default("{}"),
    /** JSON `ResearchResult`, once done. */
    result: text("result"),
    errorCode: text("error_code"),
    activeMs: integer("active_ms").notNull().default(0),
    /** +1 on every write (the API's `version`: pages keep the newest state they have seen). */
    version: integer("version").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    approvedAt: integer("approved_at"),
    deadlineAt: integer("deadline_at"),
    endedAt: integer("ended_at"),
  },
  (t) => [
    index("research_jobs_conversation_idx").on(t.conversationId, t.createdAt),
    index("research_jobs_owner_status_idx").on(t.ownerId, t.status),
  ],
);

/**
 * 영상 생성 jobs (#238 stage 3, docs/decisions/media-generation.md §14): one per `video_generate` card of a
 * conversation, owned by the conversation's owner. The row is the job's whole state — the card (the options and the
 * bound shown), the approval (`version`), the remote job id, the deadline — so a restart resumes polling from here.
 * `usage_key`: the usage row reserved at approval (`<runId>#media:<callId>`). `file_id`: the stored video, written in
 * the same transaction as `done`.
 */
export const videoJobs = sqliteTable(
  "video_jobs",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The reply of the run that called `video_generate` (the card is under its tool line; the file is linked to it). */
    messageId: text("message_id").notNull(),
    runId: text("run_id").notNull(),
    status: text("status", {
      enum: [
        "awaiting_approval",
        "submitting",
        "pending",
        "in_progress",
        "downloading",
        "done",
        "failed",
        "expired",
        "dismissed",
      ],
    }).notNull(),
    model: text("model").notNull(),
    prompt: text("prompt").notNull(),
    durationSec: integer("duration_sec").notNull(),
    /** The length asked for, when the model cannot make it — until the owner chooses one on the card (#772). */
    askedSec: integer("asked_sec"),
    /**
     * The lengths the owner may choose from, each with its bound; the one on the card has `estimate_micros` here too.
     * `[]`: nothing to choose. Null: a card made before #772, which never gets a choice.
     */
    lengths: text("lengths", { mode: "json" }).$type<{ durationSec: number; micros: number }[]>(),
    resolution: text("resolution").notNull(),
    aspectRatio: text("aspect_ratio"),
    /** The model's `generate_audio` default when the card was made (null: not stated). */
    audio: integer("audio", { mode: "boolean" }),
    /** The picture the video starts from (read and checked again at approval). No FK: a lost one must not read as none. */
    firstFrameFileId: text("first_frame_file_id"),
    /** The bound shown on the card and reserved at approval (integer micro-USD). */
    estimateMicros: integer("estimate_micros").notNull(),
    /** OpenRouter's reported cost (micro-USD), once settled. */
    costMicros: integer("cost_micros"),
    /** The media settings revision and the key mark (never the key) the card was made under. */
    settingsRevision: text("settings_revision").notNull(),
    keyMark: text("key_mark").notNull(),
    usageKey: text("usage_key"),
    /** OpenRouter's job id (`gen-vid-…`, validated). */
    remoteId: text("remote_id"),
    fileId: text("file_id").references(() => files.id, { onDelete: "set null" }),
    errorCode: text("error_code"),
    progress: integer("progress"),
    /** +1 on every write (the card's approval names the version it showed). */
    version: integer("version").notNull().default(0),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    approvedAt: integer("approved_at"),
    submittedAt: integer("submitted_at"),
    /** Approval + 60 minutes: past it a running job is `video_timeout`, whatever it is doing. */
    deadlineAt: integer("deadline_at"),
    /** When the engine handles the running job next (a poll, a retry): due rows by it, oldest first. */
    nextAt: integer("next_at"),
    /**
     * The lease of the work handling the job now: the process (its boot id) and until when. A pass takes a row that is
     * not leased, whose lease ran out, or whose lease is its own process's with no work of it under way (the work
     * ended without clearing it); the start's recovery clears every lease (the last process's).
     */
    leaseBoot: text("lease_boot"),
    leaseUntil: integer("lease_until"),
    /** Failed polls or downloads in a row (the backoff). */
    failures: integer("failures").notNull().default(0),
    endedAt: integer("ended_at"),
    /** The end notification was published (or refused for good). */
    notifiedAt: integer("notified_at"),
    /** When an end notification that failed is tried again, and how often it failed (its backoff). */
    notifyNextAt: integer("notify_next_at"),
    notifyTries: integer("notify_tries").notNull().default(0),
  },
  (t) => [
    index("video_jobs_conversation_idx").on(t.conversationId, t.createdAt),
    index("video_jobs_status_idx").on(t.status),
    index("video_jobs_next_idx").on(t.status, t.nextAt),
  ],
);

/**
 * 멀티미디어 합성 jobs (#238 stage 4-1, docs/decisions/media-generation.md §15): one per `compose_video` call. The id
 * is also its working folder's name (`compose-scratch/<id>`). `timeline_json` is the validated timeline — the one
 * column with the user's texts (subtitles); `plan_json` what the server worked out from it and the probed inputs
 * (frame and sample counts, input kinds, server-made file names — no user text). `preparing` (inputs being copied
 * and probed by the call) → `queued` → `running` → `done` (with `file_id`, in the file row's own transaction) or
 * `failed` (`error_code`). A restart fails every job not ended (`compose_interrupted`).
 */
export const composeJobs = sqliteTable(
  "compose_jobs",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** The reply of the run that called `compose_video` (the card is under its tool line; the file is linked to it). */
    messageId: text("message_id").notNull(),
    runId: text("run_id").notNull(),
    status: text("status", { enum: ["preparing", "queued", "running", "done", "failed"] }).notNull(),
    timelineJson: text("timeline_json").notNull(),
    planJson: text("plan_json"),
    /** The result's length in milliseconds (frames / 30), its frame size, its clip count, whether it has subtitles. */
    durationMs: integer("duration_ms").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    clips: integer("clips").notNull(),
    subtitles: integer("subtitles", { mode: "boolean" }).notNull(),
    /** 0–100 while running. */
    progress: integer("progress"),
    fileId: text("file_id").references(() => files.id, { onDelete: "set null" }),
    errorCode: text("error_code"),
    /** +1 on every write the card shows. */
    version: integer("version").notNull().default(0),
    /** The process that made or ran it (a restart fails every job of another process that has not ended). */
    boot: text("boot").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    startedAt: integer("started_at"),
    endedAt: integer("ended_at"),
    notifiedAt: integer("notified_at"),
    notifyNextAt: integer("notify_next_at"),
    notifyTries: integer("notify_tries").notNull().default(0),
  },
  (t) => [
    index("compose_jobs_conversation_idx").on(t.conversationId, t.createdAt),
    index("compose_jobs_status_idx").on(t.status, t.createdAt),
  ],
);

/**
 * 회의록 모드 (#273 stage ②): one row per meeting conversation (`conversations.kind = "meeting"`), made with it in one
 * transaction. `recorder_session` is the SHA-256 of the session token the recording tab got (only it uploads).
 * `live_speakers` is the provisional speaker state of the last windows (numbers only: global labels and their turns).
 * Stage ④: `final_pass` — the final speaker pass over the whole recording (`final`, or `kept` when it could not run;
 * null until then), `minutes_attempt` (+1 for every 회의록 다시 만들기), `minutes_run_id` (the attempt's run, linked in
 * the transaction that begins it), `minutes_artifact_id` (its one markdown artifact, once `done`); `final_file_id` is
 * not used (no transcript file is made). One
 * meeting recording per user (`meetings_open_owner_idx`); the server allows one recording at a time (MeetingService).
 */
export const meetings = sqliteTable(
  "meetings",
  {
    conversationId: text("conversation_id")
      .primaryKey()
      .references(() => conversations.id, { onDelete: "cascade" }),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["recording", "finishing", "ended", "finalizing", "done", "stopped", "failed"],
    }).notNull(),
    recorderSession: text("recorder_session").notNull(),
    startedAt: integer("started_at").notNull(),
    /** When its last step was done (`ended`), or when it was stopped. The recording's own end: `finish_requested_at`. */
    endedAt: integer("ended_at"),
    /** Milliseconds of recording decoded so far (sum of the pieces' decoded PCM). */
    recordedMs: integer("recorded_ms").notNull().default(0),
    /** The last piece, named by 회의 종료. */
    expectedLastSeq: integer("expected_last_seq"),
    finishRequestedAt: integer("finish_requested_at"),
    /** When the last piece arrived (or the meeting started): a recording that goes quiet for long is stopped. */
    lastPieceAt: integer("last_piece_at").notNull(),
    /** +1 on every change of the transcript (a piece's segments or speakers). */
    transcriptVersion: integer("transcript_version").notNull().default(0),
    liveSpeakers: text("live_speakers", { mode: "json" }).$type<{
      next: number;
      /** Labelled with speakers up to here. */
      until: number;
      /** Tried up to here (a window that failed counts here, not in `until`). */
      tried?: number;
      turns: { speaker: number; start: number; end: number }[];
    }>(),
    finalPass: text("final_pass", { enum: ["final", "kept"] }),
    minutesAttempt: integer("minutes_attempt").notNull().default(0),
    minutesRunId: text("minutes_run_id"),
    minutesArtifactId: text("minutes_artifact_id"),
    finalFileId: text("final_file_id"),
    errorCode: text("error_code"),
    /** The process that took it (a restart stops every recording of another process). */
    boot: text("boot").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 실시간 번역 (#287): the source language, fixed at the start (`auto`: Whisper detects it per unit). */
    sourceLang: text("source_lang", { enum: ["ko", "en", "ja", "zh", "auto"] })
      .notNull()
      .default("ko"),
    /** The translation target now (null: off). Each line's own is `meeting_translation_targets`'. */
    targetLang: text("target_lang", { enum: ["ko", "en", "ja", "zh"] }),
    /**
     * The connection translation was approved on (pinned when it was turned on — at the start or by a change from off):
     * every batch goes on it or not at all (null with `translation_pinned`: the runtime needs none). Never another one.
     */
    translationPinned: integer("translation_pinned", { mode: "boolean" }).notNull().default(false),
    translationConnectionId: text("translation_connection_id"),
    /** That connection's credential version when it was approved (`credentialBaseVersion` rule: a replaced key is not it). */
    translationCredentialVersion: integer("translation_credential_version"),
    /**
     * Why this meeting's translation stopped (PR #289 replan RA4, RC1), a fixed code — or null. For good in this
     * meeting, whatever the reason: a stop (its code: the user's, the switch, a restart, a permission taken back), a
     * pass ended by the switch or a restart, its pinned connection gone or its credential replaced
     * (`meeting_translation_connection`, RF2) — no path clears it (turning it on again neither, 회의록 다시 만들기
     * neither). Failed minutes, a policy or a usage limit are not a reason (they only hold it).
     */
    translationHalted: text("translation_halted"),
  },
  (t) => [
    uniqueIndex("meetings_open_owner_idx")
      .on(t.ownerId)
      .where(sql`status IN ('recording', 'finishing')`),
    index("meetings_status_idx").on(t.status),
  ],
);

/**
 * One uploaded piece of a meeting (about 30 s of WebM/Opus): `(meeting_id, seq)` unique, the bytes' SHA-256 (the same
 * piece again is a success, another one under the same number a conflict). `missing` rows stand for pieces that
 * never came. Times are milliseconds on the meeting's own timeline (decoded PCM): `offset_ms` where the piece starts,
 * `duration_ms` its decoded length, `unit_start_ms` where the transcribed unit began (the quiet point of the piece
 * before), `cut_ms` where it ended inside this piece (the rest is carried into the next; null: to its end).
 * `segments` holds the timed words with their provisional speakers, known secrets taken out.
 */
export const meetingPieces = sqliteTable(
  "meeting_pieces",
  {
    id: text("id").primaryKey(),
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.conversationId, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    status: text("status", {
      enum: ["received", "transcribing", "done", "failed", "missing", "discarded"],
    }).notNull(),
    sha256: text("sha256"),
    bytes: integer("bytes"),
    receivedAt: integer("received_at"),
    offsetMs: integer("offset_ms"),
    durationMs: integer("duration_ms"),
    unitStartMs: integer("unit_start_ms"),
    cutMs: integer("cut_ms"),
    segments: text("segments", { mode: "json" }).$type<
      /** `lang` (#287): the language Whisper detected for the unit (a meeting in 자동 감지 only). */
      { start: number; end: number; text: string; speaker: number | null; lang?: string }[]
    >(),
    errorCode: text("error_code"),
    /** The meeting's `transcript_version` when this row last changed. */
    version: integer("version").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("meeting_pieces_seq_idx").on(t.meetingId, t.seq),
    index("meeting_pieces_version_idx").on(t.meetingId, t.version),
  ],
);

/**
 * #660: a meeting's names for its speaker numbers, once the numbers no longer change: written by its owner ("": this
 * number stays a number), or found by the minutes run — then `line` is the transcript line (`seq.index`) it is in.
 */
export const meetingSpeakerNames = sqliteTable(
  "meeting_speaker_names",
  {
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.conversationId, { onDelete: "cascade" }),
    speaker: integer("speaker").notNull(),
    name: text("name").notNull(),
    line: text("line"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.meetingId, t.speaker] })],
);

/**
 * 실시간 번역 (#287, T5): where a meeting's translation target changed — the server's line boundary `(from_seq,
 * from_index)` (the first line that did not exist yet when it changed) and the target from there on (null: off). A
 * line's target is the last boundary at or before it (in `seq`, then segment order), so a retry keeps the target its
 * line was first given.
 */
export const meetingTranslationTargets = sqliteTable(
  "meeting_translation_targets",
  {
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.conversationId, { onDelete: "cascade" }),
    fromSeq: integer("from_seq").notNull(),
    fromIndex: integer("from_index").notNull(),
    targetLang: text("target_lang", { enum: ["ko", "en", "ja", "zh"] }),
    /**
     * The connection approved for these lines when this target was set (PR #289 r2): they go on it or not at all —
     * a later approval (turned on again after its owner turned it off — RD1) covers only the lines after its own
     * boundary. Null: none needed.
     */
    connectionId: text("connection_id"),
    /** Its credential version then (RA2): a key replaced since is not this approval. */
    credentialVersion: integer("credential_version"),
    /**
     * Why this approval was revoked (RC1), or null: its connection gone or its credential replaced
     * (`meeting_translation_connection` — its lines, translated or not, 번역 실패), turned off by its owner
     * (`meeting_translation_off`, RD1) or its meeting's translation halted for good (any other code — what was
     * translated stays shown, the rest 번역 실패). Its lines are never sent again.
     */
    revoked: text("revoked"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.meetingId, t.fromSeq, t.fromIndex] })],
);

/**
 * 실시간 번역 (#287, T3·T5): one confirmed line's translation, keyed `(meeting_id, seq, line_index)` (its `seq.index` —
 * stable through the final pass and every rescrub). `source_fp` binds it to what was sent: the masked words of every
 * line of its batch (from `ctx_seq.ctx_index`, the first context line, to `end_seq.end_index`, the batch's last line),
 * the languages — checked before it is stored and at every read (a value registered later changes the masked words:
 * the translation is hidden and made again). `text`: masked with the known secrets (null while `failed`).
 * `attempts`: batches tried for it; `failed` with attempts left is retried after a wait.
 */
export const meetingTranslations = sqliteTable(
  "meeting_translations",
  {
    meetingId: text("meeting_id")
      .notNull()
      .references(() => meetings.conversationId, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    lineIndex: integer("line_index").notNull(),
    targetLang: text("target_lang", { enum: ["ko", "en", "ja", "zh"] }).notNull(),
    text: text("text"),
    sourceFp: text("source_fp").notNull(),
    ctxSeq: integer("ctx_seq").notNull(),
    ctxIndex: integer("ctx_index").notNull(),
    endSeq: integer("end_seq").notNull(),
    endIndex: integer("end_index").notNull(),
    status: text("status", { enum: ["done", "failed"] }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    errorCode: text("error_code"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.meetingId, t.seq, t.lineIndex] })],
);
