import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, gte, inArray, isNull, lt, or } from "drizzle-orm";
import { FILE_KINDS, FILE_LIMITS, type FileKind, type UploadedFile } from "@agentlee/shared";
import type { FileWriteLock } from "../backup/lock.js";
import type { ConversationStore } from "../conversations/store.js";
import type { Db } from "../db/client.js";
import { files } from "../db/schema.js";
import { scrubKnown, type KnownSecrets } from "../secrets/known.js";
import { storagePaths, type StoragePaths } from "../storage/paths.js";

export type FileRow = typeof files.$inferSelect;

/** Server-generated file ids (crypto.randomUUID) — the only names the store ever gives a file on disk. */
const FILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SAFE_DIR = /^[A-Za-z0-9_-]{1,128}$/;

/** The store's folder for this conversation is a link or not a folder: nothing is written there. */
export class StoreLinkError extends Error {
  constructor() {
    super("store_link");
    this.name = "StoreLinkError";
  }
}

/** The uploader cancelled this upload (`DELETE /api/uploads/:uploadId`) before it was stored: nothing is kept. */
export class UploadCancelledError extends Error {
  constructor() {
    super("upload_cancelled");
    this.name = "UploadCancelledError";
  }
}

/**
 * The upload id is already this user's — a file's (`<id>`) or a zip's (`<id>:<n>`, #372 review 1): one upload id is
 * one upload, whatever its kind, so its cancel never reaches another upload's files. Nothing is kept (a client error).
 */
export class UploadIdTakenError extends Error {
  constructor() {
    super("upload_id_taken");
    this.name = "UploadIdTakenError";
  }
}

/** A zip's time (#372 Q2 A) ran out before its files were stored — while a backup held the lock, say: none is kept. */
export class StoreLateError extends Error {
  constructor() {
    super("zip_timeout");
    this.name = "StoreLateError";
  }
}

/**
 * Whether one upload id is a user's already (#372): the upload's file (`<id>`), or a zip's files (`<id>:0`, `<id>:1`
 * …). Two lookups, each keyed by both columns of the unique (user_id, upload_id) index — the zip's as a range (`:` <
 * `;`) — so a new id never walks the user's other files (review 2: one `OR` used the user column only). Arguments:
 * `uploadTakenArgs`.
 */
export const UPLOAD_TAKEN_SQL =
  "SELECT 1 FROM files WHERE user_id = ? AND upload_id = ? " +
  "UNION ALL SELECT 1 FROM files WHERE user_id = ? AND upload_id >= ? AND upload_id < ? LIMIT 1";
const uploadTakenArgs = (userId: string, uploadId: string) => [
  userId,
  uploadId,
  userId,
  `${uploadId}:`,
  `${uploadId};`,
];

/** How long a cancel is remembered for an upload that has not arrived (longer than any upload can take). */
export const CANCEL_TTL_MS = 6 * 3600_000;
/** Unresolved cancels (no upload came yet) one user may have at a time (review #102 7차). */
export const MAX_PENDING_CANCELS = 100;
/**
 * Every statement on `upload_cancellations` (review #102 7차): keyed by the primary key `(user_id, upload_id)`, a
 * user's count by its prefix, expiry by the `created_at` index — never a scan (a test checks the query plans).
 */
export const CANCEL_SQL = {
  find: "SELECT 1 FROM upload_cancellations WHERE user_id = ? AND upload_id = ? AND created_at >= ?",
  count: "SELECT count(*) AS n FROM upload_cancellations WHERE user_id = ? AND created_at >= ?",
  insert: "INSERT OR REPLACE INTO upload_cancellations (user_id, upload_id, created_at) VALUES (?, ?, ?)",
  drop: "DELETE FROM upload_cancellations WHERE user_id = ? AND upload_id = ?",
  expire: "DELETE FROM upload_cancellations WHERE created_at < ?",
} as const;
/** Client upload ids: UUIDs (any version), lower case. */
export const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** `addGenerated`'s `guard` said no once the file-write lock was held: nothing was stored. */
export class FileAddCancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "FileAddCancelledError";
  }
}

export class FileLimitError extends Error {
  /** `remaining`: the places left when several files were refused together (#372, `addAll`). */
  constructor(readonly remaining?: number) {
    super("too_many_files");
    this.name = "FileLimitError";
  }
}
/** `fileIds` of a new message that are not this conversation's unsent files. */
export class AttachmentError extends Error {
  constructor() {
    super("invalid_attachment");
    this.name = "AttachmentError";
  }
}

/**
 * The one file rule of a run (#48 file tools, #45/#106 context): a file is the run's when it went with a message
 * that is still active (`isActive`: the conversation's active messages — the turn's input included). Unsent
 * composer files are not.
 */
export function sentWithActive(
  f: { messageId: string | null },
  isActive: (messageId: string) => boolean,
): boolean {
  return f.messageId !== null && isActive(f.messageId);
}

export function toUploadedFile(f: FileRow): UploadedFile {
  return {
    id: f.id,
    conversationId: f.conversationId,
    messageId: f.messageId ?? null,
    uploadId: f.uploadId ?? null,
    // Stored scrubbed; scrubbed again for secrets registered since (round 25) — by the name's own rule (`scrubName`).
    name: scrubName(f.name),
    kind: f.kind,
    mediaType: f.mediaType,
    bytes: f.bytes,
    createdAt: f.createdAt,
  };
}

/**
 * The name shown for a file: the last path segment, NFC, without control characters or bidi controls (every
 * `Bidi_Control` character — U+061C ALM too, #376 U1 review), cut to `FILE_LIMITS.nameChars` code points (keeping the
 * extension). Never used in a path.
 */
export function cleanName(raw: string): string {
  return cutName(tidyName(raw));
}

/** `cleanName` before its cut: the last path segment, NFC, no control or bidi control characters, trimmed. */
function tidyName(raw: string): string {
  return (raw.split(/[\\/]/).pop() ?? "")
    .normalize("NFC")
    .replace(/[\p{Cc}\p{Bidi_Control}]/gu, "")
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "�")
    .trim();
}

/** A tidied name cut to `FILE_LIMITS.nameChars` code points, keeping its extension (at most 12 of them). */
function cutName(base: string): string {
  const chars = Array.from(base);
  if (chars.length <= FILE_LIMITS.nameChars) return base;
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? Array.from(base.slice(dot)).slice(0, 12).join("") : "";
  return chars.slice(0, FILE_LIMITS.nameChars - Array.from(ext).length).join("") + ext;
}

/**
 * A file name with the known secrets masked (#376 U1 review): `scrubKnown`, with the end of its stem — the name before
 * its extension (its last dot after the first character, as `cutName` reads it) — masked as an end too. That is where
 * `cutName` cuts: a secret registered after a name was stored cut there is in it only as far as the cut kept it — its
 * start right before the extension, no whole value — and is found as the start of a value a text ends inside:
 * `scrubKnown`'s tail rule, `TAIL_MIN` characters of it or more (fewer stay — they can be any word's). A stored name does
 * not say whether it was cut (a mask after the cut changes its length), so every name is masked so. The one rule of a
 * file name: the store's (`maskedName`; a zip's numbered names, `zipFileNames`), the answers' and the list's
 * (`toUploadedFile`), and the rescrub's (`secrets/columns.ts`, `files.name` — kind `name`).
 */
export function scrubName(name: string, opts: { registry?: KnownSecrets } = {}): string {
  const whole = scrubKnown(name, opts);
  const dot = whole.lastIndexOf(".");
  if (dot <= 0) return whole;
  const stem = whole.slice(0, dot);
  const masked = scrubKnown(stem, opts);
  return masked === stem ? whole : scrubKnown(masked + whole.slice(dot), opts);
}

/**
 * The name a file is stored under — uploaded, out of a zip or made by the agent (#376 U1 review, #406). `raw`: the name
 * as it came, whole — never masked, cut or changed by the caller. In this order:
 *
 * 1. the known secrets are masked in it (whatever changes the name first can leave parts of a value no rule finds);
 * 2. it is shaped: the caller's own `shape` (a made file's extension, a suffix), then `cleanName`, with the secrets
 *    masked once more before its cut (tidying can put a value together);
 * 3. the finished name is masked by the name's rule (`scrubName`: what the cut keeps can join the extension into a
 *    known value, and the start of one can end its stem).
 *
 * `empty` when nothing is left. It masks with the secrets known when it runs: the store calls it inside the file-write
 * lock, in the synchronous step that inserts the row — neither it nor `shape` may wait.
 */
export function maskedName(raw: string, empty = "file", shape?: (masked: string) => string): string {
  const masked = scrubName(raw);
  return scrubName(cutName(scrubKnown(tidyName(shape ? shape(masked) : masked)))) || empty;
}

/**
 * A conversation's places held by approved video jobs (#238 stage 3, review item 3): a job submitted and not ended
 * whose file is not stored yet holds one of the conversation's `FILE_LIMITS.perConversation` places, so an upload or
 * another generated file cannot take the place its paid video will need. Every count check of a new file adds these
 * (the job storing its own file excludes itself: the `?` after the conversation id, '' for everyone else).
 */
const VIDEO_HELD = `(SELECT count(*) FROM video_jobs WHERE conversation_id = ? AND file_id IS NULL AND id <> ?
  AND status IN ('submitting', 'pending', 'in_progress', 'downloading'))`;
/**
 * #238 stage 4 (review R8): a composition not ended (`preparing`, `queued`, `running`) holds one place the same way —
 * counted by every check of a new file (uploads, generated files, a fork's copies); the job storing its own result
 * leaves itself out (the same job id as above: ids are UUIDs, never shared between the two tables).
 */
const COMPOSE_HELD = `(SELECT count(*) FROM compose_jobs WHERE conversation_id = ? AND file_id IS NULL AND id <> ?
  AND status IN ('preparing', 'queued', 'running'))`;
const PLACES = `(SELECT count(*) FROM files WHERE conversation_id = ?) + ${VIDEO_HELD} + ${COMPOSE_HELD}`;
/** The values `PLACES` binds, in order: the conversation, and the job storing its own file ('' for everyone else). */
const placesArgs = (conversationId: string, exceptJob = "") => [
  conversationId,
  conversationId,
  exceptJob,
  conversationId,
  exceptJob,
];

export type FileStoreOptions = {
  now?: () => number;
  /** Tests: runs once the upload is checked, right before its row and file are committed. */
  beforeCommit?: () => Promise<void>;
  /** Tests only (#372): a zip's store fails at this step — moving entry `index` in, or the commit. */
  zipFault?: (step: "move" | "commit", index: number) => void;
  /**
   * Tests only (#376): a failure at this step — making an upload's temporary file (`tempFile`), resolving a cancel's
   * record (`takeCancel`), or in its store (`add`): moving the file in, inserting its row.
   */
  uploadFault?: (step: "temp" | "rename" | "insert" | "cancel") => void;
};

/**
 * Uploaded files (#22): rows in `files`, bytes at `files/<user>/<conversation>/<file id>` under DATA_DIR. Every
 * change to the folder happens inside `lock.write()` (the backup's file-write lock, #37) together with its row, and
 * synchronously — so no other change in this process runs in between, and a backup sees both halves or neither.
 *
 * Order of an add: the checked file is renamed into place, then the row is inserted *only if* the conversation has
 * fewer than `FILE_LIMITS.perConversation` files (one statement — the count check cannot be raced); if it has not,
 * the file is unlinked again. A crash between the two leaves a file without a row, which `sweep()` removes at the
 * next start — never a row without its file (that would fail every backup, `FILE_REFERENCES`).
 */
export class FileStore {
  readonly paths: StoragePaths;
  private readonly now: () => number;
  /** Called with every made file once its row is committed (`onGenerated`). */
  private generated: ((row: FileRow) => void) | undefined;
  /** Upload ids being received now, by user (#376): a file's, a zip's or a big upload's — one upload at a time each. */
  private readonly receiving = new Set<string>();

  constructor(
    private readonly db: Db,
    dataDir: string,
    private readonly lock: FileWriteLock,
    conversations: ConversationStore,
    private readonly opts: FileStoreOptions = {},
  ) {
    this.paths = storagePaths(dataDir);
    this.now = opts.now ?? Date.now;
    // A deleted conversation's files go right after its rows (the route holds the lock around both).
    // What could not go now stays a job of the delete and is retried (#54, conversations/purge.ts).
    conversations.onDeleted((c) => void this.removeConversationFiles(c.ownerId, c.id));
  }

  /**
   * The one callback after a made file is stored (#340): app.ts queues its text for extraction here, so every maker
   * that stores through `addGenerated` — documents, python outputs, transcripts, media, web pictures (the extractor
   * leaves those out) — is read like an upload. Called after the row committed; a callback that throws never undoes
   * the file (it is then queued at the next start, `FileExtracts.resume`).
   */
  onGenerated(callback: (row: FileRow) => void): void {
    this.generated = callback;
  }

  get(id: string): FileRow | undefined {
    return this.db.select().from(files).where(eq(files.id, id)).get();
  }

  /**
   * The verified citations of a file in its conversation (#24, the viewer's "is this range a checked passage"):
   * id, the stored quote and locator JSON. Never served — the viewer only compares against them.
   */
  verifiedCitations(
    conversationId: string,
    fileId: string,
    /** Just this citation (the viewer link's own, #186 review 8차). */
    citationId: string,
  ): { id: string; quote: string; locator: string; unitHash: string | null; snippet: string }[] {
    return this.db.$client
      .prepare(
        `SELECT id, quote, locator, unit_hash AS unitHash, snippet FROM citations
         WHERE id = ? AND conversation_id = ? AND file_id = ? AND status = 'verified' AND quote IS NOT NULL
           AND locator IS NOT NULL`,
      )
      .all(citationId, conversationId, fileId) as {
      id: string;
      quote: string;
      locator: string;
      unitHash: string | null;
      snippet: string;
    }[];
  }

  list(conversationId: string): FileRow[] {
    return this.db
      .select()
      .from(files)
      .where(eq(files.conversationId, conversationId))
      .orderBy(asc(files.createdAt), asc(files.id))
      .all();
  }

  /**
   * Whether the file went with a message that is still part of the conversation (`messages.active` — not cut off
   * by an edit or a regeneration; #48 file tools, #106 context: "files of active messages + the current input").
   * Unsent composer files are not.
   */
  isActiveAttachment(f: Pick<FileRow, "messageId" | "conversationId">): boolean {
    const active = (id: string) =>
      !!this.db.$client
        .prepare("SELECT 1 FROM messages WHERE id = ? AND conversation_id = ? AND active = 1")
        .get(id, f.conversationId);
    return sentWithActive(f, active);
  }

  count(conversationId: string): number {
    return (
      this.db.$client
        .prepare("SELECT count(*) AS n FROM files WHERE conversation_id = ?")
        .get(conversationId) as { n: number }
    ).n;
  }

  /**
   * The conversation's places taken (#238 stage 3): its files plus those held by approved video jobs (`VIDEO_HELD`;
   * `exceptJob`: not that job's own).
   */
  placesTaken(conversationId: string, exceptJob = ""): number {
    return (
      this.db.$client.prepare(`SELECT ${PLACES} AS n`).get(...placesArgs(conversationId, exceptJob)) as {
        n: number;
      }
    ).n;
  }

  /**
   * Whether this file is a video job's checked result (#238 stage 3) or a composition's (stage 4, checked the same way
   * before it was stored): the only MP4s served inline.
   */
  isVerifiedVideo(fileId: string): boolean {
    return !!this.db.$client
      .prepare(
        `SELECT 1 FROM video_jobs WHERE file_id = ? AND status = 'done'
         UNION ALL SELECT 1 FROM compose_jobs WHERE file_id = ? AND status = 'done' LIMIT 1`,
      )
      .get(fileId, fileId);
  }

  /** Whether this file is a web picture's copy (#307: its `web_images` mark — kept by forks). */
  isWebImage(fileId: string): boolean {
    return !!this.db.$client.prepare("SELECT 1 FROM web_images WHERE file_id = ?").get(fileId);
  }

  /**
   * THE age rule of a stored file (#307 확정 3, replan RZ4): a web picture's copy is never for a youth account — its
   * own (a fork made while it was an adult one keeps the mark) as well as another's. `viewer` is the account as it is
   * now (read at every request). Every owner path that lists or serves files asks this: the HTTP file routes and the
   * MCP file tools (`FileTools`, which also never read a web picture's text).
   */
  webImageAllowed(viewer: { youth?: unknown } | undefined, f: Pick<FileRow, "id">): boolean {
    return !(viewer?.youth === true && this.isWebImage(f.id));
  }

  /** Absolute path of a file's bytes (where it should be — reads and writes go through `storeDir`). */
  pathOf(f: Pick<FileRow, "userId" | "conversationId" | "id">): string {
    return this.paths.uploadedFile(f.userId, f.conversationId, f.id);
  }

  /**
   * The folder `files/<user>/<conversation>`, checked step by step with `lstat` from the store's root down: each
   * one a plain folder, never a symbolic link (review #102: `O_NOFOLLOW` guards only the last name — a linked
   * user or conversation folder would read, write or delete outside the store). `create`: missing steps are made
   * (owner-only). Undefined when a step is missing (and not to be made), a link or not a folder.
   */
  storeDir(userId: string, conversationId: string, create = false): string | undefined {
    if (!SAFE_DIR.test(userId) || !SAFE_DIR.test(conversationId)) return undefined;
    const steps = [this.paths.files, path.join(this.paths.files, userId)];
    steps.push(path.join(steps[1]!, conversationId));
    for (const [i, dir] of steps.entries()) {
      let st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!st && create) {
        fs.mkdirSync(dir, { recursive: i === 0, mode: 0o700 });
        st = fs.lstatSync(dir);
      }
      if (!st || st.isSymbolicLink() || !st.isDirectory()) return undefined;
    }
    return steps[2]!;
  }

  /**
   * Opens a stored file for reading: through checked folders only, never a link, only a regular file of the size
   * its row says. Returns the descriptor (the caller closes it) or undefined.
   */
  open(f: FileRow): number | undefined {
    const dir = this.storeDir(f.userId, f.conversationId);
    if (!dir) return undefined;
    const file = path.join(dir, f.id);
    let fd: number;
    try {
      // O_NONBLOCK: a FIFO in its place cannot hold the request (refused by the type check below).
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch {
      return undefined;
    }
    try {
      const st = fs.fstatSync(fd);
      // Checked again after the open: the folders are still plain folders and the name is still this file.
      const named = fs.lstatSync(file, { throwIfNoEntry: false });
      if (
        st.isFile() &&
        st.size === f.bytes &&
        this.storeDir(f.userId, f.conversationId) === dir &&
        named?.ino === st.ino &&
        named.dev === st.dev
      )
        return fd;
    } catch {
      // refused below
    }
    fs.closeSync(fd);
    return undefined;
  }

  /** A fresh temp file name for an upload being received (in `uploads-tmp/`, created owner-only). */
  tempFile(): string {
    this.opts.uploadFault?.("temp");
    fs.mkdirSync(this.paths.uploadsTmp, { recursive: true, mode: 0o700 });
    return path.join(this.paths.uploadsTmp, `${crypto.randomUUID()}.part`);
  }

  /**
   * The entries of one zip (#372), stored together or not at all: every checked entry (`tmp`, in the zip's working
   * folder) moved into the store and its row added in one synchronous database transaction — the places counted and
   * the rows inserted with nothing else in between — or, when the conversation has fewer places left than entries,
   * none (`FileLimitError` with the places left). Refused as cancelled (`UploadCancelledError`) when the zip's
   * upload was cancelled meanwhile. Each row's upload id is `<the zip's upload id>:<n>` (the index is unique per
   * user), and its `createdAt` the zip's time plus its place, so the list keeps the zip's order. A failure on the way
   * — a move, the commit — takes every moved file out again. The names are made inside the file-write lock (`names`,
   * #406), in the same synchronous step as the insert: masked with the secrets known then, as `add`'s.
   */
  async addAll(input: {
    userId: string;
    conversationId: string;
    uploadId: string;
    createdAt: number;
    entries: readonly { kind: FileKind; bytes: number; sha256: string; tmp: string }[];
    /** The entries' names, in their order (`zipFileNames`): asked once, inside the lock, when there is room for all. */
    names: () => readonly string[];
    /** The zip's time is over (#372 Q2 A): looked at once the lock is held and right before the rows go in. */
    late?: () => boolean;
  }): Promise<FileRow[]> {
    await this.opts.beforeCommit?.();
    return this.lock.write(() => {
      if (this.takeCancel(input.userId, input.uploadId)) throw new UploadCancelledError();
      // A backup may have held the lock past the zip's time.
      if (input.late?.()) throw new StoreLateError();
      if (this.uploadTaken(input.userId, input.uploadId)) throw new UploadIdTakenError();
      const left = FILE_LIMITS.perConversation - this.placesTaken(input.conversationId);
      if (input.entries.length > left) throw new FileLimitError(Math.max(0, left));
      const names = input.names();
      const rows: FileRow[] = input.entries.map((e, k) => ({
        id: crypto.randomUUID(),
        userId: input.userId,
        conversationId: input.conversationId,
        messageId: null,
        uploadId: `${input.uploadId}:${k}`,
        // Known secrets never reach a stored row: just made, with the secrets known now.
        name: names[k]!,
        kind: e.kind,
        mediaType: FILE_KINDS[e.kind].mediaType,
        bytes: e.bytes,
        sha256: e.sha256,
        createdAt: input.createdAt + k,
      }));
      const dir = this.storeDir(input.userId, input.conversationId, true);
      if (!dir) throw new StoreLinkError();
      const moved: FileRow[] = [];
      try {
        for (const [k, row] of rows.entries()) {
          this.opts.zipFault?.("move", k);
          fs.renameSync(input.entries[k]!.tmp, path.join(dir, row.id));
          moved.push(row);
        }
        // Still within its time right before the rows go in (the moves are undone below).
        if (input.late?.()) throw new StoreLateError();
        const insert = this.db.$client.prepare(
          `INSERT INTO files (id, user_id, conversation_id, message_id, upload_id, name, kind, media_type, bytes,
             sha256, created_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
        );
        this.db.$client.transaction(() => {
          // Counted again inside the transaction that adds them: no other write runs in between.
          const free = FILE_LIMITS.perConversation - this.placesTaken(input.conversationId);
          if (rows.length > free) throw new FileLimitError(Math.max(0, free));
          for (const row of rows)
            insert.run(
              row.id,
              row.userId,
              row.conversationId,
              row.uploadId,
              row.name,
              row.kind,
              row.mediaType,
              row.bytes,
              row.sha256,
              row.createdAt,
            );
          this.opts.zipFault?.("commit", rows.length);
        })();
      } catch (e) {
        for (const row of moved) this.unlinkAndPrune(row);
        throw e;
      }
      return rows;
    });
  }

  /**
   * Moves a received and checked upload (`tmp`) into the store and adds its row. Throws `FileLimitError` when the
   * conversation already has the maximum (the file is not kept). `tmp` is gone afterwards either way. The row is made
   * inside the file-write lock, in the same synchronous step as its insert (#376 U1): the name is masked with the
   * secrets known then — one registered while this waited for the lock (a backup holds it) included.
   */
  async add(input: {
    userId: string;
    conversationId: string;
    uploadId: string;
    name: string;
    kind: FileKind;
    bytes: number;
    sha256: string;
    tmp: string;
    /** Checked inside the lock right before the file is moved in: true — nothing is stored (`StoreLateError`). */
    late?: () => boolean;
  }): Promise<FileRow> {
    await this.opts.beforeCommit?.();
    // When it came (the list's order), not when a backup let it in.
    const createdAt = this.now();
    return this.lock.write(() => {
      const row: FileRow = {
        id: crypto.randomUUID(),
        userId: input.userId,
        conversationId: input.conversationId,
        messageId: null,
        uploadId: input.uploadId,
        // Known secrets never reach a stored row (round 26): masked here, with no wait before the insert below — a
        // secret registered after it is the rescrub's (`files.name`), which its registration schedules.
        name: maskedName(input.name),
        kind: input.kind,
        mediaType: FILE_KINDS[input.kind].mediaType,
        bytes: input.bytes,
        sha256: input.sha256,
        createdAt,
      };
      // Cancelled while it came in: discarded here, in the same synchronous step that would store it — a cancel
      // either finds the row (and deletes it) or is found here.
      // Resolved too: the one upload this cancel was for has come and been refused (`takeCancel`).
      if (this.takeCancel(row.userId, input.uploadId)) {
        fs.rmSync(input.tmp, { force: true });
        throw new UploadCancelledError();
      }
      if (this.uploadTaken(row.userId, input.uploadId)) {
        fs.rmSync(input.tmp, { force: true });
        throw new UploadIdTakenError();
      }
      // Its time ran out, or it ended, while it waited for the lock (#376 — a backup may hold it).
      if (input.late?.()) throw new StoreLateError();
      const dir = this.storeDir(row.userId, row.conversationId, true);
      if (!dir) throw new StoreLinkError();
      const dest = path.join(dir, row.id);
      this.opts.uploadFault?.("rename");
      fs.renameSync(input.tmp, dest);
      let added = false;
      try {
        this.opts.uploadFault?.("insert");
        // The count check and the insert are one statement: concurrent uploads cannot both take the last place.
        added =
          this.db.$client
            .prepare(
              `INSERT INTO files (id, user_id, conversation_id, message_id, upload_id, name, kind, media_type, bytes,
                 sha256, created_at)
               SELECT ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?
               WHERE ${PLACES} < ?`,
            )
            .run(
              row.id,
              row.userId,
              row.conversationId,
              row.uploadId,
              row.name,
              row.kind,
              row.mediaType,
              row.bytes,
              row.sha256,
              row.createdAt,
              ...placesArgs(row.conversationId),
              FILE_LIMITS.perConversation,
            ).changes === 1;
      } finally {
        if (!added) this.unlinkAndPrune(row);
      }
      if (!added) throw new FileLimitError();
      return row;
    });
  }

  /**
   * Stores a file the agent made (#49, `doc_create`): moved from `tmp` into the store like an upload, its row
   * linked to the reply that made it (`messageId`, the run's assistant message) and without an upload id — so it is
   * never a composer file (cannot be attached to another message or removed with ✕) and it reaches a later
   * session's context while that reply is in the history (#45). It takes one of the conversation's
   * `FILE_LIMITS.perConversation` places, checked in the same statement as the insert (`FileLimitError`), and once
   * stored its text is queued for extraction (`onGenerated`, #340). `tmp` is gone afterwards either way. `guard`:
   * asked inside the file-write lock, right before the rename and the insert — false (or a throw) stores nothing
   * (`FileAddCancelledError`). A writer that waited behind a backup re-checks there whether it may still store (#173
   * review 2: an interrupted run). The row is made inside the lock too, in the same synchronous step as its insert
   * (#406, as `add`): its name is masked with the secrets known then.
   */
  async addGenerated(input: {
    userId: string;
    conversationId: string;
    messageId: string;
    /** The name it is made from, as it came — whole, not masked, cut or suffixed (`maskedName`'s `raw`). */
    name: string;
    /** What the tool makes of that name (an extension, a suffix): given it masked, inside the lock — synchronous. */
    shape?: (masked: string) => string;
    kind: FileKind;
    bytes: number;
    sha256: string;
    tmp: string;
    guard?: () => boolean;
    /**
     * #238 stage 3: a video job's result (stage 4: also a composition's) — the place its job holds is its own (`jobId`
     * is left out of the held count),
     * and `commit` runs in the **same transaction** as the insert (the job's `file_id` and `done`): false (or a throw)
     * rolls the row back and removes the file (`FileAddCancelledError`).
     */
    video?: { jobId: string; commit: (row: FileRow) => boolean };
    /**
     * #307: runs in the **same transaction** as the insert (a web picture's mark, figure number and source —
     * `WebImageStore.insert`): false (or a throw) rolls the row back and removes the file (`FileAddCancelledError`).
     */
    commit?: (row: FileRow) => boolean;
  }): Promise<FileRow> {
    // When it was made (the list's order), not when a backup let it in.
    const createdAt = this.now();
    const stored = await this.lock.write(() => {
      const row: FileRow = {
        id: crypto.randomUUID(),
        userId: input.userId,
        conversationId: input.conversationId,
        messageId: input.messageId,
        uploadId: null,
        name: maskedName(input.name, `document.${input.kind}`, input.shape),
        kind: input.kind,
        mediaType: FILE_KINDS[input.kind].mediaType,
        bytes: input.bytes,
        sha256: input.sha256,
        createdAt,
      };
      let allowed: boolean;
      try {
        allowed = input.guard?.() ?? true;
      } catch {
        allowed = false;
      }
      if (!allowed) {
        fs.rmSync(input.tmp, { force: true });
        throw new FileAddCancelledError();
      }
      const dir = this.storeDir(row.userId, row.conversationId, true);
      if (!dir) {
        fs.rmSync(input.tmp, { force: true });
        throw new StoreLinkError();
      }
      fs.renameSync(input.tmp, path.join(dir, row.id));
      let added = false;
      let refused = false;
      try {
        added = this.db.$client.transaction(() => {
          const inserted =
            this.db.$client
              .prepare(
                `INSERT INTO files (id, user_id, conversation_id, message_id, upload_id, name, kind, media_type, bytes,
                   sha256, created_at)
                 SELECT ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?
                 WHERE ${PLACES} < ?`,
              )
              .run(
                row.id,
                row.userId,
                row.conversationId,
                row.messageId,
                row.name,
                row.kind,
                row.mediaType,
                row.bytes,
                row.sha256,
                row.createdAt,
                ...placesArgs(row.conversationId, input.video?.jobId ?? ""),
                FILE_LIMITS.perConversation,
              ).changes === 1;
          const commit = input.video?.commit ?? input.commit;
          if (!inserted || !commit) return inserted;
          let ok: boolean;
          try {
            ok = commit(row);
          } catch {
            ok = false;
          }
          // Rolled back with the insert: nothing of it stays.
          if (!ok) {
            refused = true;
            throw new FileAddCancelledError();
          }
          return true;
        })();
      } catch (e) {
        if (!(e instanceof FileAddCancelledError)) throw e;
      } finally {
        if (!added) this.unlinkAndPrune(row);
      }
      if (refused) throw new FileAddCancelledError();
      if (!added) throw new FileLimitError();
      return row;
    });
    // Committed (#340): its text is read in the background like an upload's. A failing callback leaves the stored file
    // as it is — without an extraction row, which the next start queues (`FileExtracts.resume`).
    try {
      this.generated?.(stored);
    } catch {
      // queued at the next start
    }
    return stored;
  }

  /**
   * A fork's copy of a stored file (#52, "이어서 대화하기"): its bytes copied into the new conversation's folder (never
   * a link to the original — the copy outlives it, #54) and a new row owned by `to.userId`, without an upload id and
   * with no message yet (the fork links it in the same transaction). Synchronous; the caller holds the file-write lock
   * and the transaction, and calls `discard` for every copy if that transaction does not commit. Undefined when the
   * original's bytes cannot be read or are not what its row says (nothing is kept then).
   */
  copyFrom(src: FileRow, to: { userId: string; conversationId: string }): FileRow | undefined {
    const fd = this.open(src);
    if (fd === undefined) return undefined;
    const row: FileRow = {
      id: crypto.randomUUID(),
      userId: to.userId,
      conversationId: to.conversationId,
      messageId: null,
      uploadId: null,
      name: scrubKnown(cleanName(src.name)) || `file.${src.kind}`,
      kind: src.kind,
      mediaType: FILE_KINDS[src.kind].mediaType,
      bytes: src.bytes,
      sha256: src.sha256,
      createdAt: this.now(),
    };
    let out: number | undefined;
    let written = false;
    try {
      const dir = this.storeDir(row.userId, row.conversationId, true);
      if (!dir) throw new StoreLinkError();
      out = fs.openSync(
        path.join(dir, row.id),
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600,
      );
      written = true;
      const hash = crypto.createHash("sha256");
      const buf = Buffer.allocUnsafe(1 << 16);
      let total = 0;
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, null);
        if (n === 0) break;
        hash.update(buf.subarray(0, n));
        let off = 0;
        while (off < n) off += fs.writeSync(out, buf, off, n - off);
        total += n;
      }
      fs.closeSync(out);
      out = undefined;
      if (total !== src.bytes || hash.digest("hex") !== src.sha256) {
        this.unlinkAndPrune(row);
        return undefined;
      }
    } catch (e) {
      if (out !== undefined) fs.closeSync(out);
      if (written) this.unlinkAndPrune(row);
      throw e;
    } finally {
      fs.closeSync(fd);
    }
    try {
      const added =
        this.db.$client
          .prepare(
            `INSERT INTO files (id, user_id, conversation_id, message_id, upload_id, name, kind, media_type, bytes,
               sha256, created_at)
             SELECT ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?
             WHERE ${PLACES} < ?`,
          )
          .run(
            row.id,
            row.userId,
            row.conversationId,
            row.name,
            row.kind,
            row.mediaType,
            row.bytes,
            row.sha256,
            row.createdAt,
            ...placesArgs(row.conversationId),
            FILE_LIMITS.perConversation,
          ).changes === 1;
      if (!added) throw new FileLimitError();
    } catch (e) {
      this.unlinkAndPrune(row);
      throw e;
    }
    return row;
  }

  /** Removes a copy's bytes (`copyFrom`) whose transaction did not commit. */
  discard(f: Pick<FileRow, "userId" | "conversationId" | "id">): void {
    this.unlinkAndPrune(f);
  }

  /** Links a fork's copied file to its copied message (`copyFrom` leaves none), in the fork's transaction. */
  linkCopy(id: string, messageId: string): void {
    this.db.update(files).set({ messageId }).where(eq(files.id, id)).run();
  }

  /** Files the agent made in the reply `messageId` (#49), oldest first. */
  generatedOf(conversationId: string, messageId: string): FileRow[] {
    return this.db
      .select()
      .from(files)
      .where(
        and(eq(files.conversationId, conversationId), eq(files.messageId, messageId), isNull(files.uploadId)),
      )
      .orderBy(asc(files.createdAt), asc(files.id))
      .all();
  }

  /**
   * `file_ref` parts for a new message's `fileIds` (in the order given, duplicates dropped). Throws
   * `AttachmentError` unless every id is an unsent file of this conversation. Synchronous: runs inside the
   * transaction that creates the message (`attach` follows in the same one).
   */
  refs(
    conversationId: string,
    fileIds: readonly string[],
  ): { type: "file_ref"; fileId: string; name: string }[] {
    const ids = [...new Set(fileIds)];
    if (!ids.length) return [];
    const rows = this.db
      .select()
      .from(files)
      .where(and(inArray(files.id, ids), eq(files.conversationId, conversationId), isNull(files.messageId)))
      .all();
    if (rows.length !== ids.length) throw new AttachmentError();
    // Never a cancelled upload's file, however the client came to name it (review #102 6차).
    if (rows.some((r) => r.uploadId && this.isCancelled(r.userId, r.uploadId))) throw new AttachmentError();
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => ({ type: "file_ref" as const, fileId: id, name: byId.get(id)!.name }));
  }

  /** Marks the files as sent with `messageId`; throws `AttachmentError` if one was taken meanwhile. */
  attach(conversationId: string, messageId: string, fileIds: readonly string[]): void {
    const ids = [...new Set(fileIds)];
    if (!ids.length) return;
    const changed = this.db
      .update(files)
      .set({ messageId })
      .where(and(inArray(files.id, ids), eq(files.conversationId, conversationId), isNull(files.messageId)))
      .run().changes;
    if (changed !== ids.length) throw new AttachmentError();
  }

  /** An edited message replaces `from`: its files now belong to `to` (same transaction as the edit). */
  moveToMessage(conversationId: string, from: string, to: string): void {
    this.db
      .update(files)
      .set({ messageId: to })
      .where(and(eq(files.conversationId, conversationId), eq(files.messageId, from)))
      .run();
  }

  /** A cancel is on record for this upload (within the last `CANCEL_TTL_MS`): one keyed lookup. */
  isCancelled(userId: string, uploadId: string): boolean {
    return !!this.db.$client.prepare(CANCEL_SQL.find).get(userId, uploadId, this.now() - CANCEL_TTL_MS);
  }

  /**
   * The upload has come and is refused because it was cancelled: true, and its record goes (resolved). Synchronous
   * (one lookup, one delete): an upload refused here is never stored.
   */
  takeCancel(userId: string, uploadId: string): boolean {
    this.opts.uploadFault?.("cancel");
    if (!this.isCancelled(userId, uploadId)) return false;
    this.db.$client.prepare(CANCEL_SQL.drop).run(userId, uploadId);
    return true;
  }

  /** Some file of this user already came with this upload id — its own (`<id>`) or a zip's (`<id>:<n>`, #372). */
  uploadTaken(userId: string, uploadId: string): boolean {
    return !!this.db.$client.prepare(UPLOAD_TAKEN_SQL).get(...uploadTakenArgs(userId, uploadId));
  }

  /**
   * The file one upload id of this user stored on its own (`<id>` — never a zip's entries), or undefined. A big upload
   * (#376) asked to finish again — its first answer lost on the way — answers with it.
   */
  byUpload(userId: string, uploadId: string): FileRow | undefined {
    return this.db
      .select()
      .from(files)
      .where(and(eq(files.userId, userId), eq(files.uploadId, uploadId)))
      .get();
  }

  /**
   * Holds an upload id while its upload comes in (#376 review 1): a one-request upload, a zip and a big upload in
   * pieces take it the same way, so two uploads of one id can never be under way together — whichever comes second is
   * refused (`invalid_request`), in either order. False when it is held already. Released with `releaseUpload` when
   * that upload ends, however it ends; a stored one is then known by its row (`uploadTaken`).
   */
  reserveUpload(userId: string, uploadId: string): boolean {
    const key = `${userId}:${uploadId}`;
    if (this.receiving.has(key)) return false;
    this.receiving.add(key);
    return true;
  }

  releaseUpload(userId: string, uploadId: string): void {
    this.receiving.delete(`${userId}:${uploadId}`);
  }

  /** Removes cancels older than `CANCEL_TTL_MS` (start-up and a timer, not only when someone cancels). */
  expireCancels(): number {
    return this.db.$client.prepare(CANCEL_SQL.expire).run(this.now() - CANCEL_TTL_MS).changes;
  }

  /**
   * Cancels an upload by the client's id (review #102 6차), wherever it is: not arrived or still coming in (it is
   * discarded when it would be stored), or stored and unsent (deleted now). "attached" when it already went with
   * a message (nothing changes).
   */
  async cancelUpload(userId: string, uploadId: string): Promise<"cancelled" | "attached" | "too_many"> {
    return this.lock.write(() => {
      const t = this.now();
      // Keyed by the unique (user_id, upload_id) index: the upload's file, or a zip's files (`<id>:<n>`, #372) — one
      // upload id is only ever one of them (`uploadTaken`).
      const rows = this.db
        .select()
        .from(files)
        .where(
          and(
            eq(files.userId, userId),
            or(
              eq(files.uploadId, uploadId),
              and(gte(files.uploadId, `${uploadId}:`), lt(files.uploadId, `${uploadId};`)),
            ),
          ),
        )
        .all();
      if (rows.some((r) => r.messageId)) return "attached";
      if (rows.length) {
        // Stored and unsent: resolved now — no record is kept (and none is left behind).
        this.db.$client.transaction(() => {
          this.db.$client.prepare(CANCEL_SQL.drop).run(userId, uploadId);
          for (const row of rows) this.db.delete(files).where(eq(files.id, row.id)).run();
        })();
        for (const row of rows) this.unlinkAndPrune(row);
        return "cancelled";
      }
      // Not arrived (or still coming in): kept on record, also across a restart, until it comes or expires.
      if (!this.isCancelled(userId, uploadId)) {
        const pending = (
          this.db.$client.prepare(CANCEL_SQL.count).get(userId, t - CANCEL_TTL_MS) as { n: number }
        ).n;
        if (pending >= MAX_PENDING_CANCELS) return "too_many";
      }
      this.db.$client.prepare(CANCEL_SQL.insert).run(userId, uploadId, t);
      return "cancelled";
    });
  }

  /** Removes an unsent file (the composer's ✕): its row, then its bytes. False when it was already sent. */
  async remove(id: string): Promise<boolean> {
    return this.lock.write(() => {
      const row = this.get(id);
      if (!row) return true;
      if (row.messageId) return false;
      this.db.delete(files).where(eq(files.id, id)).run();
      this.unlinkAndPrune(row);
      return true;
    });
  }

  /**
   * After a conversation's rows are gone: its files (names the store gives, nothing else) and the folders left
   * empty. True once none of its files is left — checked again afterwards, not assumed (#54: the delete's job retries
   * until then, conversations/purge.ts). A linked or non-folder place is not ours: nothing is touched there, and the
   * store never wrote through it (true). The caller holds the file-write lock.
   */
  removeConversationFiles(userId: string, conversationId: string): boolean {
    if (!SAFE_DIR.test(userId) || !SAFE_DIR.test(conversationId)) return true;
    const dir = this.storeDir(userId, conversationId);
    if (!dir) return true;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true }))
        // A link in our place is removed as a link (rmSync never follows the last name).
        if (FILE_ID.test(e.name) && (e.isFile() || e.isSymbolicLink()))
          fs.rmSync(path.join(dir, e.name), { force: true });
    } catch {
      // unreadable or not removable now: seen below, and tried again
    }
    this.pruneEmpty(userId, conversationId);
    const left = this.storeDir(userId, conversationId);
    if (!left) return true;
    try {
      return !fs.readdirSync(left).some((n) => FILE_ID.test(n));
    } catch {
      return false;
    }
  }

  private unlinkAndPrune(f: Pick<FileRow, "userId" | "conversationId" | "id">): void {
    const dir = this.storeDir(f.userId, f.conversationId);
    if (!dir) return;
    try {
      fs.rmSync(path.join(dir, f.id), { force: true });
    } catch {
      // left for the sweep
    }
    this.pruneEmpty(f.userId, f.conversationId);
  }

  /** Removes the conversation folder and then the user folder if they are empty — plain folders only. */
  private pruneEmpty(userId: string, conversationId: string): void {
    const dir = this.storeDir(userId, conversationId);
    if (!dir) return;
    try {
      fs.rmdirSync(dir);
      fs.rmdirSync(path.dirname(dir));
    } catch {
      // not empty (or gone)
    }
  }

  /**
   * Start-up clean-up (inside the lock): empties `uploads-tmp/` (uploads cut off by the last shutdown), removes
   * store files that have no row (a crash between rename and insert, a conversation deleted while its folder could
   * not be removed, a user deleted from the database), then folders left empty. Only names the store itself gives
   * (`<file id>` under `<user>/<conversation>/`) are ever removed — anything else in `files/` is left alone.
   * Returns how many files went.
   */
  sweep(): number {
    fs.rmSync(this.paths.uploadsTmp, { recursive: true, force: true });
    let removed = 0;
    // A linked store root is not walked at all (ensureLayout refuses one at start; this is the second line).
    const root = fs.lstatSync(this.paths.files, { throwIfNoEntry: false });
    if (!root || root.isSymbolicLink() || !root.isDirectory()) return 0;
    const known = new Set(
      (
        this.db.$client.prepare("SELECT id, user_id, conversation_id FROM files").all() as {
          id: string;
          user_id: string;
          conversation_id: string;
        }[]
      ).map((f) => `${f.user_id}/${f.conversation_id}/${f.id}`),
    );
    const dirs = (dir: string) => {
      try {
        return fs
          .readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && SAFE_DIR.test(e.name))
          .map((e) => e.name);
      } catch {
        return [];
      }
    };
    // Dirent types are the entries' own (links are not followed), so a linked user or conversation folder is
    // skipped; `storeDir` checks the path again before anything is removed.
    for (const user of dirs(this.paths.files))
      for (const conv of dirs(path.join(this.paths.files, user))) {
        const dir = this.storeDir(user, conv);
        if (!dir) continue;
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!FILE_ID.test(e.name) || !(e.isFile() || e.isSymbolicLink())) continue;
          if (known.has(`${user}/${conv}/${e.name}`)) continue;
          fs.rmSync(path.join(dir, e.name), { force: true });
          removed++;
        }
        this.pruneEmpty(user, conv);
      }
    return removed;
  }
}
