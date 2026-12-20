import crypto from "node:crypto";
import { eq, sql as dsql } from "drizzle-orm";
import { MessagePart, publicParts, type PublicPart, type StreamEvent } from "@agentlee/shared";
import { messageShell, replayableUpdates } from "../conversations/store.js";
import {
  isPartUpdate,
  isPlaceSlot,
  judgedUpdatePart,
  judgePlaceLists,
  PLACE_LIST_MARK,
  placeUpdateAsStored,
} from "../conversations/place-lists.js";
import { messages } from "../db/schema.js";
import { snippetKey } from "../citations/store.js";
import { checkStructured } from "../artifacts/store.js";
import type { ArtifactKind } from "@agentlee/shared";
import { forgetCitedTextHashes, parseMarks, scrubFile } from "../files/scrub.js";
import { scrubName } from "../files/store.js";
import type { Db } from "../db/client.js";
import { logEvent, type EventLogger } from "../logging.js";
import { TEXT_COLUMNS, type RescrubKind } from "./columns.js";
import { maskMeeting } from "../meetings/redact.js";
import { remaskTranslationRows } from "../meetings/translate.js";
import {
  CLEANUP_PENDING_KEY,
  COMPACTED_KEY,
  compactionCheckpointed,
  compactionState,
  readKey,
} from "./markers.js";
import { runVacuum, truncateCheckpoint } from "./compact.js";
import {
  KNOWN_PLACEHOLDER,
  KnownSecrets,
  knownMasks,
  knownSecrets,
  REDACTED_CONTENT,
  scrubContent,
  scrubEventSequence,
  scrubKnown,
} from "./known.js";
import {
  finalHits,
  jsonHolds,
  REPLACED_COLUMNS,
  replacementOf,
  SEGMENT_NUMBERS,
  storedJson,
  storedOrReplaced,
  isPlaceList,
  storedParts,
  storedSegments,
  type ReplacedColumn,
} from "./serialized.js";

/**
 * Background rescrub of stored rows (review rounds 25–26): when a secret that may already be stored is registered
 * (a connection key, a `.env` value at startup, a session after a restart), every text column that holds user or
 * runtime content (`TEXT_COLUMNS` with a `rescrub` kind) is scrubbed again, in small chunks with a yield to the
 * event loop between them, so a value stored before anyone knew it was a secret does not stay in the database.
 * A pass that fails keeps its values pending and is retried with backoff (`secrets.rescrub_failed`, a fixed code).
 * Reads and responses are scrubbed as well (defence in depth); this makes the rows themselves clean.
 */

type Column = { name: string; kind: RescrubKind };
type Table = {
  table: string;
  columns: Column[];
  /** A trigger that makes the rows immutable (lifted for the scrub only, inside its transaction). */
  immutable?: string;
  /** Columns recomputed from the scrubbed ones (content hashes, sizes). */
  derived?: (row: Record<string, unknown>, sql: Db["$client"]) => Record<string, unknown>;
};

// The persisted clean-up state (markers.ts): re-exported for callers and tests.
export { CLEANUP_PENDING_KEY, COMPACTED_KEY, compactionCheckpointed } from "./markers.js";
const markPending = (sql: Db["$client"]) =>
  sql
    .prepare(
      "insert into settings (key, value) values (?, '1') on conflict(key) do update set value = excluded.value",
    )
    .run(CLEANUP_PENDING_KEY);

const sha256 = (s: string) => crypto.createHash("sha256").update(s, "utf8").digest("hex");

const DERIVED: Record<string, Pick<Table, "immutable" | "derived">> = {
  // A row with a revision (#188 review 11): a scrub is a write of it, so its revision goes up with it — a page then
  // takes the scrubbed answer over an older one of the same settings (apps/web/src/instructions/rev.ts).
  dreaming_users: {
    derived: (r, sql) => ({
      rev:
        ((
          sql.prepare("select rev from dreaming_users where rowid = ?").get(r._rowid) as
            { rev: number } | undefined
        )?.rev ?? 0) + 1,
    }),
  },
  sources: { derived: (r) => (typeof r.body === "string" ? { body_hash: sha256(r.body) } : {}) },
  // The duplicate key (a hash) follows the scrubbed snippet (#25).
  citations: {
    derived: (r) => (typeof r.snippet === "string" ? { snippet_key: snippetKey(r.snippet) } : {}),
  },
  artifact_versions: {
    immutable: "artifact_versions_immutable",
    // Changed content is checked against its artifact's kind (#53 review): masked chart data that no longer fits
    // its schema is written as the unreadable state, not as data drawn wrong.
    derived: (r, sql) => {
      if (typeof r.content !== "string") return {};
      const kind = (
        sql
          .prepare(
            "select a.kind as kind from artifact_versions v join artifacts a on a.id = v.artifact_id where v.rowid = ?",
          )
          .get(r._rowid) as { kind?: ArtifactKind } | undefined
      )?.kind;
      const content = checkStructured(kind, r.content);
      return { content, content_hash: sha256(content), bytes: Buffer.byteLength(content, "utf8") };
    },
  },
};

/**
 * The tables and columns to rescrub, from `TEXT_COLUMNS` (`run_events` is handled per run, as a stream, and
 * `file_segments` per file — `rescrubFiles`).
 */
export const RESCRUB_TABLES: readonly Table[] = (() => {
  const byTable = new Map<string, Column[]>();
  for (const [key, rule] of Object.entries(TEXT_COLUMNS)) {
    if (!("rescrub" in rule)) continue;
    const [table, name] = key.split(".") as [string, string];
    // Run events go per run (a stream), extracted file text per file (its units in document order, #48).
    // A meeting's words per meeting, in speech order (#273): a secret said across two pieces is found whole.
    // A meeting's translations per meeting too (#287): joined in line order, a value split over two lines is found.
    if (
      table === "run_events" ||
      table === "file_segments" ||
      table === "meeting_pieces" ||
      table === "meeting_translations"
    )
      continue;
    byTable.set(table, [...(byTable.get(table) ?? []), { name, kind: rule.rescrub }]);
  }
  return [...byTable].map(([table, columns]) => ({ table, columns, ...DERIVED[table] }));
})();

const LOCATOR = "file_segments.locator" as const;

/**
 * #297: a run event's data as it is stored — `data`, the stored `before` masked by value (as one run's stream), through
 * the one function a new event is stored through too (`storedJson` with its column, `RunManager.emit` — PR #346 r5):
 * kept only with its structure (its body text only, `StreamEvent`) and checked as JSON text (field by field). Null: it
 * cannot be — the event is left out, new or stored (PR #346 r3, the user's decision: a replay goes on with the others;
 * no stand-in event, which a page would apply and so change what it shows).
 */
function eventAsStored(before: unknown, data: unknown, registry: KnownSecrets): string | null {
  const fin = storedJson(before, { column: "run_events.data", after: data, registry });
  return fin.ok ? JSON.stringify(fin.value) : null;
}

/**
 * #297 (PR #346 r2): the research jobs among `changes` whose plan (once approved or awaited) or checkpoint (while it
 * researches or writes) this pass replaced by its neutral value — the job cannot go on, and a card waiting for an
 * approval of no plan would wait for good: one not ended yet ends failed in the same write, its version raised (the
 * card's newest state). `plan_failed` for a plan lost at the approval, `runtime_error` otherwise. Their ids.
 */
function researchLost(
  sql: Db["$client"],
  changes: readonly { rowid: number; set: Record<string, unknown>; before: Record<string, unknown> }[],
): string[] {
  const out: string[] = [];
  for (const { rowid, set } of changes) {
    const planGone = Object.hasOwn(set, "plan") && set.plan === replacementOf("research_jobs.plan");
    const stateGone = Object.hasOwn(set, "state") && set.state === replacementOf("research_jobs.state");
    if (!planGone && !stateGone) continue;
    const row = sql.prepare("select id, status from research_jobs where rowid = ?").get(rowid) as
      { id: string; status: string } | undefined;
    if (!row) continue;
    const open =
      (planGone && ["awaiting_approval", "researching", "writing"].includes(row.status)) ||
      (stateGone && ["researching", "writing"].includes(row.status));
    if (!open) continue;
    const code = planGone && row.status === "awaiting_approval" ? "plan_failed" : "runtime_error";
    const at = Date.now();
    const r = sql
      .prepare(
        `update research_jobs set status = 'failed', error_code = ?, ended_at = ?, updated_at = ?, version = version + 1
         where rowid = ? and status = ?`,
      )
      .run(code, at, at, rowid, row.status);
    if (r.changes) out.push(row.id);
  }
  return out;
}

/**
 * #297 (PR #346 r3): a file whose stored units this pass changed is read again — its extraction row's time moves on,
 * the stamp of the extracts' read cache (files/extract.ts `scrubbedFile`): a unit read just before (with the value's
 * registration already counted in the cache's stamp) is not served from memory as it was.
 */
function readAgain(sql: Db["$client"], fileId: string): void {
  sql
    .prepare("update file_extracts set updated_at = max(updated_at + 1, ?) where file_id = ?")
    .run(Date.now(), fileId);
}

/** The research jobs a message's parts (JSON text) hold a card of. */
function cardsOf(parts: unknown): Set<string> {
  const out = new Set<string>();
  if (typeof parts !== "string") return out;
  try {
    const v = JSON.parse(parts) as unknown;
    if (Array.isArray(v))
      for (const p of v as { type?: unknown; jobId?: unknown }[])
        if (p?.type === "research" && typeof p.jobId === "string") out.add(p.jobId);
  } catch {
    // not JSON: no card
  }
  return out;
}

/**
 * #297 (PR #346 r3): the research jobs whose card this pass replaced (a message's research part became a masked text
 * part — a known value its job's id could not keep). Its approve and cancel are on that card: a job not ended yet ends
 * failed in the same write, its version raised (`plan_failed` while planned or awaiting approval, `runtime_error`
 * after); the engine is told after (`research.lost`). Their ids.
 */
function researchCardsLost(
  sql: Db["$client"],
  changes: readonly { rowid: number; set: Record<string, unknown>; before: Record<string, unknown> }[],
): string[] {
  const out: string[] = [];
  for (const { set, before } of changes) {
    if (!Object.hasOwn(set, "parts")) continue;
    const now = cardsOf(set.parts);
    for (const id of cardsOf(before.parts)) {
      if (now.has(id)) continue;
      const row = sql.prepare("select status from research_jobs where id = ?").get(id) as
        { status: string } | undefined;
      if (
        !row ||
        !["planning", "clarifying", "awaiting_approval", "researching", "writing"].includes(row.status)
      )
        continue;
      const code = ["planning", "clarifying", "awaiting_approval"].includes(row.status)
        ? "plan_failed"
        : "runtime_error";
      const at = Date.now();
      const r = sql
        .prepare(
          `update research_jobs set status = 'failed', error_code = ?, ended_at = ?, updated_at = ?, version = version + 1
           where id = ? and status = ?`,
        )
        .run(code, at, at, id, row.status);
      if (r.changes) out.push(id);
    }
  }
  return out;
}

const CHUNK = 200;
/** #362 round 5: a chunk's rows are written and the event loop let go once this long went by (a row is never split). */
const SLICE_MS = 20;
const tick = () => new Promise<void>((r) => setImmediate(r));

/**
 * #297 (the user's decision, 2026-12-13): what a stored value becomes when not even its masked form is clean — a text
 * the mask, an artifact version unreadable, and a structured column its approved replacement: secrets/serialized.ts
 * `replacementOf`, the one table its new writes take it from too (PR #346 r5 — a message's parts one masked text part,
 * a unit's locator no place `{}`, read as the existing no-location path by files/text.ts `placeOf`).
 */
function neutralOf(kind: RescrubKind, column: string | undefined): string | null {
  if (kind === "text" || kind === "name") return KNOWN_PLACEHOLDER;
  if (kind === "content") return REDACTED_CONTENT;
  if (kind === "parts") return replacementOf("messages.parts");
  return isReplaced(column) ? replacementOf(column) : "{}";
}

const isReplaced = (column: string | undefined): column is ReplacedColumn =>
  column !== undefined && (REPLACED_COLUMNS as readonly string[]).includes(column);

/** Whether a value as it is stored still holds a known value (the final string — #297). */
/**
 * A message's place lists as its parts' JSON text has them: each with its public index (#362 review round 8 — what its
 * run's updates follow). Unreadable: none.
 */
function placeListsIn(json: string | null): string {
  try {
    const shown = publicParts(MessagePart.array().parse(JSON.parse(json ?? "[]")));
    return JSON.stringify(shown.flatMap((p, k) => (isPlaceList(p) ? [[k, p]] : [])));
  } catch {
    return "[]";
  }
}

function storedHolds(v: string | null, kind: RescrubKind, registry: KnownSecrets): boolean {
  if (v === null) return false;
  return kind === "text" || kind === "name" || kind === "content"
    ? finalHits(v, registry).length > 0
    : jsonHolds(v, registry);
}

/**
 * A stored value scrubbed again (with every value known): by value as before, then checked as it is stored (#297 —
 * JSON's escaping, a mask that makes another value) and masked field by field; not clean even so, the column's
 * neutral value (`neutralOf`). `fixed: false`: not even that is clean — the row is left as it is and counted.
 */
function rescrubValue(
  v: string,
  kind: RescrubKind,
  registry: KnownSecrets,
  column?: string,
  judged?: MessagePart[],
): { value: string | null; fixed: boolean } {
  let next: string | null;
  if (kind === "text") next = scrubKnown(v, { registry });
  else if (kind === "name") next = scrubName(v, { registry });
  else if (kind === "content") next = scrubContent(v, { registry });
  else
    try {
      // A message's parts whose place lists were judged first (#362 round 4, `judgePlaceLists`): from there.
      const parsed = judged ?? (JSON.parse(v) as unknown);
      // Masked by value with its structure kept (PR #346 r1 P1-1: keys as they are, the column's schema), then checked
      // as stored; a value that cannot keep both: the column's approved replacement — through the very functions its new
      // writes store through (PR #346 r5: `storedParts`, `storedOrReplaced`), so the two never differ.
      if (kind === "parts" && Array.isArray(parsed)) {
        const fin = storedParts(parsed as MessagePart[], { registry });
        next = !fin.ok
          ? neutralOf(kind, column)
          : fin.value === parsed && !judged
            ? v
            : JSON.stringify(fin.value);
      } else if (isReplaced(column)) next = storedOrReplaced(column, parsed, { registry, text: v });
      else {
        const fin = storedJson(parsed, { registry });
        next = !fin.ok ? neutralOf(kind, column) : fin.value === parsed ? v : JSON.stringify(fin.value);
      }
    } catch {
      next = scrubKnown(v, { registry });
    }
  if (!storedHolds(next, kind, registry)) return { value: next, fixed: true };
  const neutral = neutralOf(kind, column);
  return storedHolds(neutral, kind, registry) ? { value: v, fixed: false } : { value: neutral, fixed: true };
}

export type RescrubOptions = {
  registry?: KnownSecrets;
  /**
   * #297 (PR #346 r2): research jobs this pass ended — their plan or checkpoint replaced by its neutral value, the row
   * failed in that same write (`researchLost`). The engine stops their live work and tells subscribers and the owner.
   */
  research?: { lost(ids: readonly string[]): void };
  /** 회의록 모드 (#273): masks one meeting whole, its held words included (`MeetingService.remask`). */
  meetings?: { remask(meetingId: string, o: { look?: KnownSecrets; inTx?: () => void }): boolean };
  /** Wait before a pass (registrations in a burst share one). */
  delayMs?: number;
  /** First retry after a failed pass; doubles up to `maxRetryMs`. */
  retryMs?: number;
  maxRetryMs?: number;
  /** The compaction's `VACUUM` after a failure (compact.ts): first retry, doubling up to the maximum. */
  compactRetryMs?: number;
  maxCompactRetryMs?: number;
  log?: EventLogger;
};

export class StoredRescrub {
  private running: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private closed = false;
  /** Values not yet looked for in the stored rows: a pass looks for these only (the rest were looked for before). */
  private pending = new Set<string>();
  /** #362 round 5: `pending` as a registry (`unsettled`), made again only when `pending` changed (`pendingVersion`). */
  private pendingLook: { version: number; look: KnownSecrets } | undefined;
  private pendingVersion = 0;
  private failures = 0;
  /**
   * A pass changed or removed rows and the files are not clean yet: the old values may still be in WAL frames or
   * in the database file's earlier page versions until a `wal_checkpoint(TRUNCATE)` succeeds (review #111).
   */
  private dirty = false;
  /** One-time compaction still `needed` (markers.ts): failures so far and when the next `VACUUM` may run. */
  private compactFailures = 0;
  private nextCompactAt = 0;
  private readonly off: () => void;
  private readonly registry: KnownSecrets;
  private readonly delayMs: number;
  private readonly retryMs: number;
  private readonly maxRetryMs: number;
  private readonly compactRetryMs: number;
  private readonly maxCompactRetryMs: number;

  constructor(
    private readonly db: Db,
    private readonly opts: RescrubOptions = {},
  ) {
    this.registry = opts.registry ?? knownSecrets;
    this.delayMs = opts.delayMs ?? 100;
    this.retryMs = opts.retryMs ?? 1000;
    this.maxRetryMs = opts.maxRetryMs ?? 60_000;
    this.compactRetryMs = opts.compactRetryMs ?? 60_000;
    this.maxCompactRetryMs = opts.maxCompactRetryMs ?? 3_600_000;
    this.off = this.registry.onRegistered((values) => {
      for (const v of values) this.pending.add(v);
      this.pendingVersion++;
      this.schedule();
    });
    // A clean-up left unfinished before a restart (the checkpoint was blocked): resumed.
    const sql = this.db.$client;
    if (readKey(sql, CLEANUP_PENDING_KEY)) this.dirty = true;
    // A compaction still to do: right away when it never ran here; after the backoff when it just failed (the
    // start-up attempt, compact.ts).
    if (readKey(sql, COMPACTED_KEY) === "needed") {
      this.compactFailures = 1;
      this.nextCompactAt = Date.now() + this.compactRetryMs;
    }
    if (this.dirty || compactionState(sql) !== "done") this.schedule();
  }

  /**
   * Rows were changed elsewhere (a file extracted again over its old text, files/extract.ts) and the marker is set:
   * a checkpoint soon, like after a pass of its own.
   */
  cleanup(): void {
    this.dirty = true;
    this.schedule();
  }

  /**
   * #362 round 5: the values not yet applied to every stored row — registered, their pass not done (`pending` is cleared
   * only after a pass that left nothing unfixed). None: the stored rows are what every value makes them, so a reader
   * reads a message's place lists as stored (`ConversationStore.read`).
   */
  unsettled(): KnownSecrets | undefined {
    if (!this.pending.size) return undefined;
    if (this.pendingLook?.version !== this.pendingVersion) {
      const look = new KnownSecrets();
      for (const v of this.pending) look.add(v, { fresh: true });
      this.pendingLook = { version: this.pendingVersion, look };
    }
    return this.pendingLook.look;
  }

  /** Failed passes so far (tests, the admin's health view). */
  failed(): number {
    return this.failures;
  }

  /**
   * Starts a pass soon, for the values not yet looked for — or, with `all`, for every registered value (startup).
   */
  schedule(opts: { all?: boolean } = {}, delay = this.delayMs): void {
    if (this.closed) return;
    if (opts.all) {
      for (const v of this.registry.list()) this.pending.add(v);
      this.pendingVersion++;
    }
    if (this.running || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.running = this.run();
    }, delay);
    this.timer.unref();
  }

  private async run(): Promise<void> {
    let retry = false;
    /** #297: rows left that not even a neutral value cleans — the pass is retried, the rows cleaned are checkpointed. */
    let unfixedLeft = false;
    let compactDelay: number | undefined;
    // Always yield first: `schedule` stores this promise as `running` after the call returns. A run with nothing to
    // look for (a checkpoint retry) would otherwise finish synchronously and clear `running` before it was set —
    // leaving a settled promise that `idle()` would await forever (review #111 round 2).
    await tick();
    try {
      while (this.pending.size && !this.closed) {
        const values = [...this.pending];
        const look = new KnownSecrets();
        for (const v of values) look.add(v, { fresh: true });
        try {
          const unfixed = await this.pass(look);
          // #297: rows not clean even with a neutral value — these values are not done (looked for again, with backoff).
          if (unfixed) {
            logEvent(this.opts.log, "warn", "secrets.rescrub_unfixed", { count: unfixed });
            this.failures++;
            unfixedLeft = true;
            break;
          }
          // Only now are these values done; ones registered meanwhile stay pending for the next round.
          for (const v of values) this.pending.delete(v);
          this.pendingVersion++;
          this.failures = 0;
        } catch (e) {
          this.failures++;
          logEvent(this.opts.log, "warn", "secrets.rescrub_failed", { errorCode: "rescrub_failed", err: e });
          retry = true;
          break;
        }
      }
      // The one-time compaction (compact.ts), while it is still `needed`: the `VACUUM` again, with its own backoff
      // (a full disk does not free itself in seconds); each failure is logged once. `idle()` waits meanwhile.
      if (!retry && !this.closed && this.compactionNeeded()) {
        const wait = this.nextCompactAt - Date.now();
        if (wait > 0) compactDelay = wait;
        else if (runVacuum(this.db, this.opts.log) === "vacuumed") {
          this.compactFailures = 0;
          this.dirty = true;
        } else {
          this.compactFailures++;
          compactDelay = Math.min(
            this.maxCompactRetryMs,
            this.compactRetryMs * 2 ** Math.min(16, this.compactFailures - 1),
          );
          this.nextCompactAt = Date.now() + compactDelay;
        }
      }
      // The scrubbed rows are clean; the files are once the WAL is checkpointed into the database (whose new pages
      // carry zeroed free space, `secure_delete`) and truncated. A reader holding an old snapshot blocks it: never
      // waited for (no stall, no wait on another process or the backup's lock), retried with backoff, and the pass
      // stays unfinished — `idle()` resolves only once the files are clean.
      if (!retry && this.dirty && !this.closed) {
        const r = this.checkpoint();
        if (r === "clean") this.dirty = false;
        else {
          this.failures++;
          if (r === "busy")
            logEvent(this.opts.log, "warn", "secrets.rescrub_checkpoint_busy", {
              errorCode: "rescrub_checkpoint_busy",
            });
          retry = true;
        }
      }
    } finally {
      this.running = undefined;
    }
    if (this.closed) return;
    const retryDelay =
      retry || unfixedLeft
        ? Math.min(this.maxRetryMs, this.retryMs * 2 ** Math.min(16, this.failures - 1))
        : undefined;
    const delays = [retryDelay, compactDelay].filter((d): d is number => d !== undefined);
    if (delays.length) this.schedule({}, Math.min(...delays));
    else if (this.pending.size || this.compactionNeeded()) this.schedule();
  }

  /**
   * The files made clean, without waiting for anyone: freed pages handed back (`incremental_vacuum`, when the file is
   * in incremental mode — see compact.ts; their space is zeroed by `secure_delete` either way), then
   * `wal_checkpoint(TRUNCATE)`, which copies the new pages over the old ones in the database file and empties the
   * WAL. Only after that succeeds is the persisted marker cleared. True when clean.
   */
  private checkpoint(): "clean" | "busy" | "failed" {
    const sql = this.db.$client;
    try {
      if (sql.pragma("auto_vacuum", { simple: true }) === 2) sql.pragma("incremental_vacuum");
      if (!truncateCheckpoint(this.db)) return "busy";
      // Settling the markers is a write too (round 6: a full disk can refuse it): inside the same handling — the
      // state stays pending and the loop tries again; it never escapes as an unhandled rejection.
      sql.transaction(() => {
        compactionCheckpointed(sql);
        sql.prepare("delete from settings where key = ?").run(CLEANUP_PENDING_KEY);
      })();
      return "clean";
    } catch (e) {
      logEvent(this.opts.log, "warn", "secrets.rescrub_cleanup_failed", {
        errorCode: "rescrub_failed",
        err: e,
      });
      return "failed";
    }
  }

  /** Whether the one-time compaction is still `needed` — and, when the state cannot even be read, yes (look again). */
  private compactionNeeded(): boolean {
    try {
      return compactionState(this.db.$client) === "needed";
    } catch {
      return true;
    }
  }

  /** Resolves once no pass is waiting, running or due for a retry (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running || this.timer) {
      if (this.running) await this.running;
      else await new Promise((r) => setTimeout(r, 5));
    }
  }

  /**
   * Extracted file text (#48): each file's units together, in document order (`scrubFile` — a line-wrapped
   * base64 across two units is one value), looked at with the new values only, recomputed with everything the
   * registry knows when one is found; texts, marks and the `approximate` flag change together.
   */
  private async rescrubFiles(look: KnownSecrets): Promise<number> {
    const sql = this.db.$client;
    let after = "";
    let unfixed = 0;
    for (;;) {
      if (this.closed) return unfixed;
      const ids = sql
        .prepare(`select distinct file_id from file_segments where file_id > ? order by file_id limit ?`)
        .all(after, 50) as { file_id: string }[];
      if (!ids.length) return unfixed;
      for (const { file_id } of ids) {
        const rows = sql
          .prepare(
            `select seq, text, marks, approximate, cut, ends_early as endsEarly, locator from file_segments
             where file_id = ? order by seq`,
          )
          .all(file_id) as {
          seq: number;
          text: string;
          marks: string | null;
          approximate: number;
          cut: number;
          endsEarly: number;
          locator: string;
        }[];
        const locHit = rows.some((r) => scrubKnown(r.locator, { registry: look, tail: false }) !== r.locator);
        // #297: each unit's locator as it is stored (`file_segments.locator`), apart from its text — also in a file whose
        // text is extracted again (below), which is another queue this pass does not wait for.
        const locators = rows.map((r) =>
          locHit ? rescrubValue(r.locator, "deep", this.registry, LOCATOR) : undefined,
        );
        unfixed += locators.filter((l) => l && !l.fixed).length;
        const locatorOf = (i: number) => {
          const l = locators[i];
          return l?.fixed ? (l.value ?? replacementOf(LOCATOR)!) : rows[i]!.locator;
        };
        // A file with a unit cut for display is not scrubbed in place (the cut part is not there): it is extracted
        // again from its original bytes (`FileExtracts.reextractCut`, called when the secret was registered).
        if (rows.some((r) => r.cut)) {
          let changed = false;
          sql.transaction(() => {
            rows.forEach((r, i) => {
              if (locatorOf(i) === r.locator) return;
              sql
                .prepare(`update file_segments set locator = ? where file_id = ? and seq = ?`)
                .run(locatorOf(i), file_id, r.seq);
              changed = true;
            });
            if (changed) {
              readAgain(sql, file_id);
              markPending(sql);
            }
          })();
          if (changed) this.dirty = true;
          continue;
        }
        // A cut-off secret only where the extractor left text out (`ends_early`).
        const units = rows.map((r) => ({
          text: r.text,
          marks: parseMarks(r.marks),
          endsEarly: !!r.endsEarly,
        }));
        if (!locHit && scrubFile(units, look).every((u, i) => u.text === rows[i]!.text)) continue;
        const next = scrubFile(units, this.registry);
        let changed = false;
        sql.transaction(() => {
          rows.forEach((r, i) => {
            const n = next[i]!;
            const locator = locatorOf(i);
            const marks = n.marks ? JSON.stringify(n.marks) : null;
            const approximate = r.approximate || n.approximate ? 1 : 0;
            if (
              n.text === r.text &&
              marks === r.marks &&
              approximate === r.approximate &&
              locator === r.locator
            )
              return;
            sql
              .prepare(
                `update file_segments set text = ?, marks = ?, approximate = ?, locator = ? where file_id = ? and seq = ?`,
              )
              .run(n.text, marks, approximate, locator, file_id, r.seq);
            changed = true;
          });
          // The viewer's check hashes over the old text go with it (#24, review #123 2차).
          if (changed) forgetCitedTextHashes(sql, file_id, this.registry);
          if (changed) readAgain(sql, file_id);
          // Like every masked row (review #111): the old text may still be in WAL frames and old pages until a
          // TRUNCATE checkpoint — recorded in the same transaction, so a restart resumes the clean-up.
          if (changed) markPending(sql);
        })();
        if (changed) this.dirty = true;
      }
      after = ids.at(-1)!.file_id;
      await tick();
    }
  }

  /**
   * A meeting's transcribed words (#273, meetings/redact.ts reference 2 — replan 3): each meeting masked whole by
   * `maskMeeting` — every stored segment in speech order and the words it still holds back, `knownMasks` with `all`
   * and `tail` once, the union applied to both (the meeting service does it when it runs here: `meetings.remask`).
   * Stored text only gains masks; the meeting's and the changed pieces' versions go up (`?since=`). One synchronous
   * step per meeting: no piece is stored in between.
   */
  private async rescrubMeetings(look: KnownSecrets): Promise<void> {
    const sql = this.db.$client;
    let after = "";
    for (;;) {
      if (this.closed) return;
      const ids = sql
        .prepare(
          `select distinct meeting_id from meeting_pieces where meeting_id > ? order by meeting_id limit ?`,
        )
        .all(after, 50) as { meeting_id: string }[];
      if (!ids.length) return;
      for (const { meeting_id } of ids) {
        const changed = this.opts.meetings
          ? this.opts.meetings.remask(meeting_id, { look, inTx: () => markPending(sql) })
          : this.remaskStored(meeting_id, look);
        if (changed) this.dirty = true;
      }
      after = ids.at(-1)!.meeting_id;
      await tick();
    }
  }

  /** Without the meeting service (no words held back anywhere): the stored words alone, as `maskMeeting` does. */
  private remaskStored(meetingId: string, look: KnownSecrets): boolean {
    const sql = this.db.$client;
    return sql.transaction(() => {
      const rows = sql
        .prepare(`select id, segments from meeting_pieces where meeting_id = ? order by seq`)
        .all(meetingId) as { id: string; segments: string | null }[];
      const parsed = rows.map((r) => {
        try {
          const v = JSON.parse(r.segments ?? "[]") as unknown;
          return Array.isArray(v) ? (v as { text?: unknown }[]) : [];
        } catch {
          return [];
        }
      });
      const texts = parsed.flatMap((segs) => segs.map((x) => (typeof x.text === "string" ? x.text : "")));
      // #297: the rows as they are stored too — a value only their JSON text holds.
      const hit =
        (texts.length > 0 &&
          knownMasks(texts.join(""), { tail: true, all: true, registry: look }).length > 0) ||
        rows.some((r) => r.segments !== null && jsonHolds(r.segments, look, SEGMENT_NUMBERS));
      const clean = hit ? maskMeeting(texts, undefined, this.registry).stored : texts;
      let i = 0;
      let changed = false;
      let version: number | undefined;
      const bump = () =>
        (version ??=
          (
            sql
              .prepare(
                "UPDATE meetings SET transcript_version = transcript_version + 1 WHERE conversation_id = ? RETURNING transcript_version AS v",
              )
              .get(meetingId) as { v: number } | undefined
          )?.v ?? 0);
      // #297: each row's final result first (masked words, then checked as stored — `storedSegments`, as
      // `meetings/service.ts` stores them), and only from it whether the row, its version and the clean-up mark change.
      rows.forEach((r, k) => {
        const next = parsed[k]!.map((x) => {
          const text = clean[i++]!;
          return typeof x.text === "string" ? { ...x, text } : x;
        });
        if (r.segments === null) return;
        // PR #346 r5: through the one function every new write of them stores through too (`storedSegments`).
        const json = JSON.stringify(hit ? storedSegments(next, this.registry).segments : next);
        if (json === r.segments) return;
        sql
          .prepare(`update meeting_pieces set segments = ?, version = ? where id = ?`)
          .run(json, bump(), r.id);
        changed = true;
      });
      // #287: its translations too, joined in line order (no row is removed here — that needs the meeting service).
      const seqs = remaskTranslationRows(sql, meetingId, this.registry, look);
      if (seqs.length) {
        const v = bump();
        const ph = seqs.map(() => "?").join(",");
        sql
          .prepare(`update meeting_pieces set version = ? where meeting_id = ? and seq in (${ph})`)
          .run(v, meetingId, ...seqs);
        changed = true;
      }
      if (changed) markPending(sql);
      return changed;
    })();
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.off();
  }

  /**
   * #362 rounds 4–5: a stored message's place lists by their one judgement (`judgePlaceLists`) — its real units only
   * (an update a replay can still send: `replayableUpdates`), looked at with this pass's values first (`look`: the
   * stored lists are judged already; with every value only when those change something): its parts so judged, and
   * whether that changed any list (then it is rescrubbed — and its run's updates follow). Undefined: not a message's
   * readable parts.
   */
  private placeListsOf(
    rowid: number,
    v: string,
    look: KnownSecrets,
  ): { id: string; parts: MessagePart[]; changed: boolean } | undefined {
    const row = this.db
      .select()
      .from(messages)
      .where(dsql`rowid = ${rowid}`)
      .get();
    if (!row) return undefined;
    let parts: MessagePart[];
    try {
      parts = MessagePart.array().parse(JSON.parse(v));
    } catch {
      return undefined;
    }
    const events = replayableUpdates(this.db, row, Date.now());
    const judged = judgePlaceLists(parts, messageShell(row), { registry: this.registry, events, look });
    return { id: row.id, parts: judged.stored, changed: judged.changed };
  }

  /**
   * The part a place list's update is stored with (#362 rounds 4–5, design v3 2.2): for an update of a place list's
   * slot (`isPlaceSlot`: its part a list, or its message's part there as stored), the part its message holds at that
   * index — as stored, judged (the pass above stored it so); a list's update whose message does not hold that index:
   * the list judged in its update alone. Undefined: an update of another part. One message read per message.
   */
  private placeListShown(): (e: Extract<StreamEvent, { type: "part_update" }>) => MessagePart | undefined {
    const read = new Map<string, PublicPart[] | undefined>();
    return (e) => {
      if (!read.has(e.messageId)) {
        const m = this.db.select().from(messages).where(eq(messages.id, e.messageId)).get();
        let shown: PublicPart[] | undefined;
        try {
          shown = m ? publicParts(MessagePart.array().parse(m.parts)) : undefined;
        } catch {
          shown = undefined;
        }
        read.set(e.messageId, shown);
      }
      const shown = read.get(e.messageId);
      if (!isPlaceSlot(e, shown)) return undefined;
      return shown?.[e.partIndex] ?? judgedUpdatePart(e, this.registry);
    };
  }

  /**
   * One pass: a row is looked at with the new values only (`look`, cheap: most rows are untouched and never
   * parsed); a row with a hit is scrubbed with everything the registry knows. Any failure throws (retried).
   */
  private async pass(look: KnownSecrets): Promise<number> {
    if (!look.matcher()) return 0;
    const hit = (text: string) => scrubKnown(text, { registry: look, tail: false }) !== text;
    // A file name (#376 U1 review): also the start of a new value where its stem ends — a name stored cut before the
    // value was known keeps only that start (`scrubName`, `TAIL_MIN` characters or more).
    const nameHit = (name: string) => scrubName(name, { registry: look }) !== name;
    const sql = this.db.$client;
    let unfixed = 0;
    const lost: string[] = [];
    // #362 round 4: messages whose place lists this pass judged anew — their runs' updates follow them below.
    const placeChanged = new Set<string>();
    for (const t of RESCRUB_TABLES) {
      // A parts column is also looked at as its text parts joined, and its reasoning parts joined (round 27: a
      // secret split around a tool call is in neither part on its own) — computed in SQL, nothing parsed here.
      const joinedOf = (col: string, type: string) =>
        `(select group_concat(json_extract(j.value, '$.text'), '') from json_each("${col}") as j
          where json_extract(j.value, '$.type') = '${type}') as "_j_${type}_${col}"`;
      const cols = t.columns
        .flatMap((c) =>
          c.kind === "parts"
            ? [`"${c.name}"`, joinedOf(c.name, "text"), joinedOf(c.name, "reasoning")]
            : [`"${c.name}"`],
        )
        .join(", ");
      let after = 0;
      for (;;) {
        if (this.closed) return unfixed;
        const rows = sql
          .prepare(`select rowid as _rowid, ${cols} from "${t.table}" where rowid > ? order by rowid limit ?`)
          .all(after, CHUNK) as Record<string, unknown>[];
        if (!rows.length) break;
        const changes: { rowid: number; set: Record<string, unknown>; before: Record<string, unknown> }[] =
          [];
        // #362 round 5: rows are looked at until `SLICE_MS` went by; what was looked at is written, the event loop let go,
        // and the next chunk starts after the last row looked at.
        const sliceFrom = performance.now();
        let last = after;
        for (const row of rows) {
          if (performance.now() - sliceFrom > SLICE_MS && last !== after) break;
          last = row._rowid as number;
          const set: Record<string, unknown> = {};
          for (const c of t.columns) {
            const v = row[c.name];
            if (typeof v !== "string") continue;
            const joined = [row[`_j_text_${c.name}`], row[`_j_reasoning_${c.name}`]];
            // #362 round 4: a message's place lists by their one judgement, in every unit they are written in — one
            // it changes is rescrubbed even when the value is not in this column (in its update, or a view of it).
            const place =
              t.table === "messages" && c.kind === "parts" && v.includes(PLACE_LIST_MARK)
                ? this.placeListsOf(row._rowid as number, v, look)
                : undefined;
            const found = c.kind === "name" ? nameHit(v) : hit(v);
            if (!found && !joined.some((j) => typeof j === "string" && hit(j)) && !place?.changed) continue;
            if (place?.changed) placeChanged.add(place.id);
            const next = rescrubValue(v, c.kind, this.registry, `${t.table}.${c.name}`, place?.parts);
            // #362 review round 8: the lists as stored — one storing changed (not only one the judgement changed) has
            // its run's updates follow it too.
            if (
              place &&
              !place.changed &&
              next.fixed &&
              next.value !== v &&
              placeListsIn(v) !== placeListsIn(next.value)
            )
              placeChanged.add(place.id);
            if (!next.fixed) unfixed++;
            else if (next.value !== v) set[c.name] = next.value;
          }
          if (Object.keys(set).length) {
            // #297 (PR #346 r6): what is really stored — the columns after what is derived from them (an artifact
            // version's content checked against its kind, its unreadable state included) — checked once more. A column
            // still holding a value is not written, nor what is derived with it, and the row is not cleaned (counted).
            const derived = t.derived?.({ ...row, ...set }, sql) ?? {};
            const final: Record<string, unknown> = { ...set, ...derived };
            const held = t.columns.filter(
              (c) =>
                typeof final[c.name] === "string" &&
                storedHolds(final[c.name] as string, c.kind, this.registry),
            );
            if (held.length) {
              unfixed++;
              for (const c of held) delete final[c.name];
              if (held.some((c) => Object.hasOwn(derived, c.name)))
                for (const k of Object.keys(derived)) delete final[k];
            }
            if (Object.keys(final).length)
              changes.push({ rowid: row._rowid as number, set: final, before: row });
          }
        }
        if (changes.length) this.dirty = true;
        if (changes.length)
          sql.transaction(() => {
            // Versions are immutable (a trigger refuses updates): the one exception is this scrub — the trigger
            // is lifted and put back inside the same transaction (a failure rolls both back, and is retried).
            const triggers = t.immutable
              ? (sql
                  .prepare(
                    "select sql from sqlite_master where type = 'trigger' and tbl_name = ? and name = ?",
                  )
                  .all(t.table, t.immutable) as { sql: string }[])
              : [];
            if (triggers.length) sql.exec(`drop trigger "${t.immutable}"`);
            for (const { rowid, set } of changes) {
              const names = Object.keys(set);
              sql
                .prepare(
                  `update "${t.table}" set ${names.map((n) => `"${n}" = ?`).join(", ")} where rowid = ?`,
                )
                .run(...names.map((n) => set[n] as string | number | null), rowid);
            }
            for (const tr of triggers) sql.exec(tr.sql);
            if (t.table === "research_jobs") lost.push(...researchLost(sql, changes));
            if (t.table === "messages") lost.push(...researchCardsLost(sql, changes));
            markPending(sql);
          })();
        if (lost.length) {
          const ids = lost.splice(0);
          try {
            this.opts.research?.lost(ids);
          } catch (e) {
            logEvent(this.opts.log, "warn", "error", { err: e });
          }
        }
        after = last;
        await tick();
      }
    }
    unfixed += await this.rescrubFiles(look);
    await this.rescrubMeetings(look);
    // Run events: each run as one stream (a secret split across deltas is found too). Looked at without parsing:
    // the raw rows, and the delta texts joined in SQL.
    let afterRun = "";
    for (;;) {
      if (this.closed) return unfixed;
      const ids = sql
        .prepare(`select distinct run_id from run_events where run_id > ? order by run_id limit ?`)
        .all(afterRun, 50) as { run_id: string }[];
      if (!ids.length) break;
      for (const { run_id } of ids) {
        const rows = sql
          .prepare(`select seq, data from run_events where run_id = ? order by seq`)
          .all(run_id) as { seq: number; data: string }[];
        const joined = (
          sql
            .prepare(
              `select group_concat(t, '') as j from (select json_extract(data, '$.text') as t from run_events
               where run_id = ? and json_extract(data, '$.type') = 'delta' order by seq)`,
            )
            .get(run_id) as { j: string | null }
        ).j;
        // A run whose answer's place lists were judged anew above follows them (#362 round 4), value in it or not.
        const answer = (
          sql.prepare("select assistant_message_id as id from runs where id = ?").get(run_id) as
            { id: string } | undefined
        )?.id;
        if (
          !hit(rows.map((r) => r.data).join("\n")) &&
          !(joined && hit(joined)) &&
          !(answer && placeChanged.has(answer))
        )
          continue;
        const events = rows.map((e) => ({ seq: e.seq, raw: e.data, data: JSON.parse(e.data) as unknown }));
        const scrubbed = scrubEventSequence(events, this.registry);
        const shown = this.placeListShown();
        this.dirty = true;
        sql.transaction(() => {
          markPending(sql);
          for (const [k, e] of scrubbed.entries()) {
            // A place list's update holds the part its message holds as read (#362 round 4: the one judgement).
            const before = events[k]!.data;
            const place = isPartUpdate(before) ? shown(before) : undefined;
            const next = place
              ? placeUpdateAsStored(
                  e.data as Extract<StreamEvent, { type: "part_update" }>,
                  place,
                  this.registry,
                )
              : eventAsStored(before, e.data, this.registry);
            if (next === null)
              sql.prepare(`delete from run_events where run_id = ? and seq = ?`).run(run_id, e.seq);
            else if (next !== e.raw)
              sql
                .prepare(`update run_events set data = ? where run_id = ? and seq = ?`)
                .run(next, run_id, e.seq);
          }
        })();
      }
      afterRun = ids.at(-1)!.run_id;
      await tick();
    }
    return unfixed;
  }
}
