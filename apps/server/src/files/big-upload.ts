import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import type { FileHandle } from "node:fs/promises";
import {
  BIG_FILE_KINDS,
  FILE_LIMITS,
  fileKindOf,
  isBigUpload,
  type BigUploadError,
  type BigUploadState,
  type FileError,
  type FileKind,
} from "@agentlee/shared";
import { freeBytes as volumeFree } from "../audio/service.js";
import { logEvent, type EventLogger } from "../logging.js";
import { contentMatches } from "./detect.js";
import { receive, storeRefusal, uploadPrecheck } from "./routes.js";
import { StoreLateError, UPLOAD_ID, type FileRow, type FileStore } from "./store.js";

/**
 * Big audio and video uploads (#376, spec v2): a file of up to `FILE_LIMITS.bigBytes` sent in pieces of
 * `FILE_LIMITS.pieceBytes` — a start (`start`), the pieces in order (`piece`), a finish (`finish`) — so no request
 * comes near Cloudflare's 100 MB limit. What is under way lives in this process only: a restart drops it, its bytes
 * going with `uploads-tmp/` at the next start (Q3 A, as an upload or a meeting recording cut off by a restart).
 *
 * - Every piece goes into its own temporary file (`receive`, the uploads' one reader, D1), is checked — its size, its
 *   SHA-256 against the one the browser sent — and is then written in place into the upload's file, its bytes added to
 *   the upload's running SHA-256. The same piece again is taken by its bytes' hash (the same: nothing changes; other
 *   bytes: the upload ends).
 * - The finish checks the whole file as an upload is checked (its content against its extension, `contentMatches`)
 *   and stores it through `FileStore.add` — the cancel on record, the upload id, the conversation's places, the name's
 *   cleaning and masking, the file-write lock: all as for an upload. Asked again (its answer lost on the way), it
 *   answers with the file stored.
 * - One request of an upload at a time (`turn`). An upload ends in one place (`endNow`) and at once, whatever ends it —
 *   stored, refused, cancelled (`DELETE /api/uploads/:id` → `cancel`, before that route waits for the file-write
 *   lock), past its time, its conversation deleted: out of the map, its file gone, its upload id free, its one log
 *   line. A request of it under way finds that after each step it waited for (a piece being received is stopped) and
 *   answers how it ended; so does a late request (`ended`, kept for `maxAgeMs`) — never with a second log line. The
 *   cancel's record is never consumed here: a late start of it resolves it, a finish waiting for the lock meets it in
 *   `FileStore.add`.
 * - Room: every unfinished upload holds its declared size and one piece of `totalBytes` from its start; every piece
 *   needs the data volume's free space over the margin for itself and the pieces being received with it.
 * - An upload ends an hour after its last piece or 6 hours after its start (Q3 A) — looked at on every request, when a
 *   piece has come in, right before the file is stored (and inside the lock), and every `sweepMs` (which also stops a
 *   piece still coming in).
 * - Logs: `file.uploaded` once per upload — its fixed code, duration and ids (never a name, a size or a piece count);
 *   `file.upload_expired` and `file.upload_dropped` with a count only.
 */
export const BIG_UPLOADS = {
  /** An unfinished upload is removed this long after its last piece (Q3 A)… */
  idleMs: 60 * 60_000,
  /** …and this long after its start, whatever comes. */
  maxAgeMs: 6 * 60 * 60_000,
  /** Unfinished big uploads one user may have at a time (tabs and devices together). */
  perUser: 3,
  /** Room for every unfinished upload on the server: their declared sizes, and the piece each may be receiving. */
  totalBytes: 4 * 1024 * 1024 * 1024,
  /** Free space the data volume keeps: a start needs its size on top of it, a piece needs it. */
  freeMargin: 2 * 1024 * 1024 * 1024,
  /** How often uploads nothing comes for are looked for (memory only). */
  sweepMs: 60_000,
} as const;

export type BigUploadLimits = {
  [K in keyof typeof BIG_UPLOADS]: number;
} & {
  /** The largest audio or video file (`FILE_LIMITS.bigBytes`), the largest file of any other kind (`bytes`). */
  bigBytes: number;
  smallBytes: number;
  pieceBytes: number;
};

/** A refusal: an upload code, a big upload's own, or the conversation gone. */
export type BigRefusal = FileError | BigUploadError | "invalid_request" | "not_found";

const STATUS: Record<BigRefusal, number> = {
  invalid_request: 400,
  not_found: 404,
  file_too_large: 413,
  too_many_files: 409,
  file_type_unsupported: 415,
  file_type_mismatch: 415,
  file_empty: 400,
  file_attached: 409,
  upload_cancelled: 409,
  too_many_cancels: 429,
  upload_not_found: 404,
  upload_expired: 410,
  upload_incomplete: 409,
  upload_piece_order: 409,
  upload_piece_conflict: 409,
  upload_piece_size: 400,
  upload_piece_hash: 400,
  too_many_uploads: 429,
  upload_disk_full: 507,
  upload_failed: 500,
};

/** What a request gets: its answer, or a refusal with its status (and `boot` for `upload_not_found`). */
export type BigOutcome<T> =
  | { ok: true; status: number; body: T }
  | { ok: false; status: number; error: BigRefusal; extra?: Record<string, unknown> };

type Session = {
  userId: string;
  conversationId: string;
  uploadId: string;
  name: string;
  kind: FileKind;
  bytes: number;
  pieces: number;
  /** The upload's file, in `uploads-tmp/`: `<user id>.<upload id>.big` (both ids, never a name or a size). */
  tmp: string;
  received: number;
  /** Each piece's SHA-256, in order: a piece sent again is told apart by it. */
  shas: string[];
  /** The SHA-256 of every byte written so far, in order: the stored file's hash at the finish. */
  hash: crypto.Hash;
  createdAt: number;
  lastAt: number;
  /** The upload's requests, one after the other. */
  turn: Promise<void>;
  /** Stops the piece being received: whatever ends the upload ends its receive at once (the answer still goes out). */
  stop?: AbortController | undefined;
  /** How it ended (it is out of the map then): the answer a request of it still under way gets. */
  ended?: BigRefusal | "file_ok";
};

/** An upload that ended here: how, when, in which conversation — a late request of it is answered so. */
type Ended = { how: BigRefusal | "file_ok"; at: number; conversationId: string };
/** Ended uploads remembered at most (oldest first out); each is kept `maxAgeMs` anyway. */
const ENDED_KEPT = 10_000;

export type BigUploadsOptions = {
  store: FileStore;
  dataDir: string;
  log?: EventLogger;
  /** A stored file: its text is read like an upload's (the extraction queue). */
  onStored?: (row: FileRow) => void;
  limits?: Partial<BigUploadLimits>;
  now?: () => number;
  /** The data volume's free bytes (tests). */
  freeBytes?: (dataDir: string) => number;
  /** Tests only: a failure at this step — writing a piece in place, the finish's fsync, right before the file is stored. */
  fault?: (step: "write" | "fsync" | "store") => void;
  /** Tests only: one write of a piece's bytes into the upload's file (it may write fewer than asked — a short write). */
  writeAt?: (
    fh: FileHandle,
    buf: Buffer,
    offset: number,
    length: number,
    position: number,
  ) => Promise<number>;
};

const keyOf = (userId: string, uploadId: string) => `${userId}:${uploadId}`;

export class BigUploads {
  /** This process's id (#376): a later `upload_not_found` with another one means the server restarted meanwhile. */
  readonly boot = crypto.randomUUID();
  readonly limits: BigUploadLimits;
  private readonly sessions = new Map<string, Session>();
  private readonly ended = new Map<string, Ended>();
  /** Pieces being received now (all uploads): each needs room on the data volume. */
  private receiving = 0;
  private readonly now: () => number;
  private readonly writeAt: NonNullable<BigUploadsOptions["writeAt"]>;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly o: BigUploadsOptions) {
    this.limits = {
      ...BIG_UPLOADS,
      bigBytes: FILE_LIMITS.bigBytes,
      smallBytes: FILE_LIMITS.bytes,
      pieceBytes: FILE_LIMITS.pieceBytes,
      ...o.limits,
    };
    this.now = o.now ?? Date.now;
    this.writeAt =
      o.writeAt ??
      (async (fh, buf, offset, length, position) =>
        (await fh.write(buf, offset, length, position)).bytesWritten);
  }

  /** Starts the look for uploads past their time (every `sweepMs`). */
  open(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.sweep(), this.limits.sweepMs);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The largest file of this kind here: audio and video `bigBytes`, every other kind `smallBytes`. */
  limitOf(kind: FileKind | undefined): number {
    return kind !== undefined && BIG_FILE_KINDS.has(kind) ? this.limits.bigBytes : this.limits.smallBytes;
  }

  /** Unfinished uploads (tests). */
  get size(): number {
    return this.sessions.size;
  }

  /**
   * `POST /api/conversations/:id/uploads` `{ uploadId, name, bytes }`. The same start again (its answer lost) gets the
   * upload as it stands (200) — unless a cancel of it is on record (409) or its time ran out meanwhile (410). A start of
   * an upload that ended here gets how it ended. A new one is checked as an upload is (`uploadPrecheck`: the upload id,
   * a cancel on record, a supported format, the size — 500 MB for audio and video —, a free place), must be one that
   * goes in pieces (`isBigUpload`: audio or video over the one-request limit), and then needs room — three unfinished
   * uploads a user, `totalBytes` for all, the data volume's free space — and its upload id free of any other upload
   * being received (201).
   */
  start(i: {
    userId: string;
    conversationId: string;
    uploadId: string;
    name: string;
    bytes: number;
  }): BigOutcome<BigUploadState> {
    const key = keyOf(i.userId, i.uploadId);
    const started = this.now();
    const refuse = (error: BigRefusal) => {
      this.logEnd(i, error, started);
      return this.refusal(error);
    };
    const s = this.sessions.get(key);
    if (s) {
      // Cancelled meanwhile (its record is resolved by this late start): it ends as a cancel does.
      if (this.o.store.takeCancel(i.userId, i.uploadId)) return this.endWith(s, "upload_cancelled");
      if (s.conversationId !== i.conversationId || s.name !== i.name || s.bytes !== i.bytes)
        return this.refusal("invalid_request");
      if (this.expired(s)) return this.endWith(s, "upload_expired");
      return { ok: true, status: 200, body: this.stateOf(s) };
    }
    // A late start of an upload that ended here: how it ended (logged then, never again). A cancel of it on record is
    // resolved now — this is the late request it waited for.
    const gone = this.endedOf(key);
    if (gone) {
      if (gone.how === "upload_cancelled") this.o.store.takeCancel(i.userId, i.uploadId);
      return this.refusal(gone.how === "file_ok" ? "invalid_request" : gone.how);
    }
    const kind = fileKindOf(i.name);
    const refusal = uploadPrecheck(this.o.store, {
      userId: i.userId,
      conversationId: i.conversationId,
      uploadId: i.uploadId,
      name: i.name,
      declared: i.bytes,
      accepts: () => kind !== undefined,
      max: this.limitOf(kind),
    });
    if (refusal) return refuse(refusal);
    // One upload id is one upload (#372 review 1): a file or a zip that came with it already.
    if (this.o.store.uploadTaken(i.userId, i.uploadId)) return refuse("invalid_request");
    if (i.bytes === 0) return refuse("file_empty");
    // Only audio and video over the one-request limit go in pieces (D3 — the page's own rule): any other file, and
    // these up to that limit, is one request (`/files`).
    if (kind === undefined || !isBigUpload(i.name, i.bytes, this.limits.smallBytes))
      return refuse("invalid_request");
    let mine = 0;
    for (const x of this.sessions.values()) if (x.userId === i.userId) mine++;
    if (mine >= this.limits.perUser) return refuse("too_many_uploads");
    if (!this.room(i.bytes + this.limits.pieceBytes, i.bytes)) return refuse("upload_disk_full");
    // A file, a zip or another big upload being received with this id: one upload at a time (#376 review 1).
    if (!this.o.store.reserveUpload(i.userId, i.uploadId)) return refuse("invalid_request");
    const dir = this.o.store.paths.uploadsTmp;
    const tmp = path.join(dir, `${i.userId}.${i.uploadId}.big`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Its own name: one upload of one user has one file — no other upload holds this id (reserved just above), so
      // one left over is stale.
      fs.rmSync(tmp, { force: true });
      fs.closeSync(fs.openSync(tmp, "wx", 0o600));
    } catch {
      this.o.store.releaseUpload(i.userId, i.uploadId);
      return refuse("upload_failed");
    }
    const t = this.now();
    const session: Session = {
      userId: i.userId,
      conversationId: i.conversationId,
      uploadId: i.uploadId,
      name: i.name,
      kind,
      bytes: i.bytes,
      pieces: Math.ceil(i.bytes / this.limits.pieceBytes),
      tmp,
      received: 0,
      shas: [],
      hash: crypto.createHash("sha256"),
      createdAt: t,
      lastAt: t,
      turn: Promise.resolve(),
    };
    this.sessions.set(key, session);
    return { ok: true, status: 201, body: this.stateOf(session) };
  }

  /**
   * `PUT …/uploads/:uploadId/pieces/:seq` — piece `seq` (from 1) of `bytes` declared, `sha` its SHA-256. "aborted" when
   * the client cut the body off (nothing changes: the piece is sent again).
   */
  async piece(i: {
    userId: string;
    conversationId: string;
    uploadId: string;
    seq: number;
    declared: number | undefined;
    sha: string;
    body: Readable;
  }): Promise<BigOutcome<{ received: number }> | "aborted"> {
    const s = this.sessions.get(keyOf(i.userId, i.uploadId));
    if (!s || s.conversationId !== i.conversationId) return this.late(i);
    return this.inTurn(s, async () => {
      const early = this.lookAgain(s);
      if (early) return early;
      if (!Number.isInteger(i.seq) || i.seq < 1 || i.seq > s.pieces)
        return this.endWith(s, "upload_piece_order");
      const expected =
        i.seq < s.pieces ? this.limits.pieceBytes : s.bytes - this.limits.pieceBytes * (s.pieces - 1);
      if (i.declared !== undefined && i.declared > this.limits.pieceBytes)
        return this.endWith(s, "file_too_large");
      if (i.declared !== undefined && i.declared !== expected) return this.endWith(s, "upload_piece_size");
      const next = s.shas.length + 1;
      if (i.seq > next) return this.endWith(s, "upload_piece_order");
      // Room on the data volume for this piece, with every piece being received now (looked at and counted at once).
      if (!this.pieceRoom()) return this.endWith(s, "upload_disk_full");
      const tmp = this.o.store.tempFile();
      this.receiving++;
      s.stop = new AbortController();
      try {
        let got;
        try {
          got = await receive(i.body, tmp, this.limits.pieceBytes, s.stop.signal);
        } catch {
          // The disk refused the piece (a write, its fsync).
          return this.endWith(s, "upload_failed");
        }
        // Ended while it came in (cancelled, past its time, its conversation deleted): its receive was stopped.
        if (s.ended) return this.endedAnswer(s);
        if (got === "aborted") return "aborted";
        if (got === "too_large") return this.endWith(s, "file_too_large");
        if (got.bytes !== expected) return this.endWith(s, "upload_piece_size");
        if (got.sha256 !== i.sha) return this.endWith(s, "upload_piece_hash");
        // In only after its time (a piece that came in across the hour): never taken (Q3 A).
        if (this.expired(s)) return this.endWith(s, "upload_expired");
        if (i.seq < next) {
          // The same piece again (its answer lost): the same bytes change nothing; other bytes end the upload.
          if (s.shas[i.seq - 1] !== got.sha256) return this.endWith(s, "upload_piece_conflict");
          return { ok: true, status: 200, body: { received: s.received } };
        }
        let buf: Buffer;
        try {
          this.o.fault?.("write");
          buf = await fs.promises.readFile(tmp);
          const fh = await fs.promises.open(s.tmp, "r+");
          try {
            await this.writeAll(fh, buf, this.limits.pieceBytes * (i.seq - 1));
          } finally {
            await fh.close();
          }
        } catch {
          return s.ended ? this.endedAnswer(s) : this.endWith(s, "upload_failed");
        }
        if (s.ended) return this.endedAnswer(s);
        s.hash.update(buf);
        s.shas.push(got.sha256);
        s.received += got.bytes;
        s.lastAt = this.now();
        return { ok: true, status: 200, body: { received: s.received } };
      } finally {
        this.receiving--;
        s.stop = undefined;
        fs.rmSync(tmp, { force: true });
      }
    });
  }

  /**
   * `POST …/uploads/:uploadId/finish` — the whole file checked and stored (201). Asked again — after it was stored, or
   * while the first ask was storing it (its answer lost, or the page's deadline) — the file stored with this upload id
   * in this conversation (200). Every piece must be in: a finish without them ends the upload (409).
   */
  async finish(i: {
    userId: string;
    conversationId: string;
    uploadId: string;
  }): Promise<BigOutcome<{ row: FileRow; again: boolean }>> {
    const s = this.sessions.get(keyOf(i.userId, i.uploadId));
    if (!s || s.conversationId !== i.conversationId) return this.stored(i) ?? this.late(i);
    return this.inTurn(s, async () => {
      // A finish asked twice at once: the first one stored it.
      if (s.ended === "file_ok") return this.stored(i) ?? this.notFound();
      const early = this.lookAgain(s);
      if (early) return early;
      if (s.received < s.bytes) return this.endWith(s, "upload_incomplete");
      try {
        this.o.fault?.("fsync");
        const fh = await fs.promises.open(s.tmp, "r+");
        try {
          await fh.sync();
        } finally {
          await fh.close();
        }
      } catch {
        return s.ended ? this.endedAnswer(s) : this.endWith(s, "upload_failed");
      }
      if (s.ended) return this.endedAnswer(s);
      let matches: boolean;
      try {
        matches = contentMatches(s.tmp, s.kind);
      } catch {
        return this.endWith(s, "upload_failed");
      }
      if (!matches) return this.endWith(s, "file_type_mismatch");
      if (this.expired(s)) return this.endWith(s, "upload_expired");
      let row: FileRow;
      try {
        this.o.fault?.("store");
        row = await this.o.store.add({
          userId: s.userId,
          conversationId: s.conversationId,
          uploadId: s.uploadId,
          name: s.name,
          kind: s.kind,
          bytes: s.bytes,
          sha256: s.hash.copy().digest("hex"),
          tmp: s.tmp,
          // Ended, or past its time, while it waited for the file-write lock (a backup): nothing is stored.
          late: () => s.ended !== undefined || this.expired(s),
        });
      } catch (e) {
        if (s.ended) return this.endedAnswer(s);
        if (e instanceof StoreLateError) return this.endWith(s, "upload_expired");
        return this.endWith(s, storeRefusal(e) ?? "upload_failed");
      }
      this.endNow(s, "file_ok");
      this.o.onStored?.(row);
      return { ok: true, status: 201, body: { row, again: false } };
    });
  }

  /**
   * The cancel route (`DELETE /api/uploads/:uploadId`) for this user's upload: it ends at once — the piece being
   * received stops, its file goes — before that route waits for the file-write lock (a backup may hold it). The record
   * the route makes stays for a late request of it; a finish waiting for the lock meets it there.
   */
  cancel(userId: string, uploadId: string): void {
    const s = this.sessions.get(keyOf(userId, uploadId));
    if (s) this.endNow(s, "upload_cancelled");
  }

  /** A conversation deleted: its unfinished uploads end with it. */
  dropConversation(conversationId: string): void {
    for (const s of [...this.sessions.values()])
      if (s.conversationId === conversationId) this.endNow(s, "upload_not_found");
  }

  /** Uploads past their time (Q3 A) end — a piece still coming in is stopped —; how many. */
  sweep(): number {
    let n = 0;
    for (const s of [...this.sessions.values()])
      if (this.expired(s)) {
        this.endNow(s, "upload_expired", false);
        n++;
      }
    const old = this.now() - this.limits.maxAgeMs;
    for (const [key, e] of this.ended) if (e.at < old) this.ended.delete(key);
    if (n) logEvent(this.o.log, "info", "file.upload_expired", { count: n });
    return n;
  }

  /** Unfinished uploads a stopped server left in `uploads-tmp/` (counted at start, before the sweep empties it). */
  leftovers(): number {
    try {
      return fs.readdirSync(this.o.store.paths.uploadsTmp).filter((n) => n.endsWith(".big")).length;
    } catch {
      return 0;
    }
  }

  // ---- inside ----

  private stateOf(s: Session): BigUploadState {
    return { pieceBytes: this.limits.pieceBytes, pieces: s.pieces, received: s.received, boot: this.boot };
  }

  private refusal(error: BigRefusal): {
    ok: false;
    status: number;
    error: BigRefusal;
    extra?: Record<string, unknown>;
  } {
    return {
      ok: false,
      status: STATUS[error],
      error,
      ...(error === "upload_not_found" ? { extra: { boot: this.boot } } : {}),
    };
  }

  private notFound() {
    return this.refusal("upload_not_found");
  }

  /** The file this upload stored in this conversation, as a finish asked again answers (200). */
  private stored(i: { userId: string; conversationId: string; uploadId: string }) {
    const row = this.o.store.byUpload(i.userId, i.uploadId);
    return row && row.conversationId === i.conversationId
      ? { ok: true as const, status: 200, body: { row, again: true } }
      : undefined;
  }

  /**
   * A piece or a finish of no upload under way: how it ended here, if it did (in this conversation); a cancel of it on
   * record (kept for a late start, which resolves it); else unknown here — 404 with this server's `boot` (another `boot`
   * than its start's: the server restarted meanwhile).
   */
  private late(i: { userId: string; conversationId: string; uploadId: string }) {
    const gone = this.endedOf(keyOf(i.userId, i.uploadId));
    if (gone && gone.conversationId === i.conversationId && gone.how !== "file_ok")
      return this.refusal(gone.how);
    if (this.o.store.isCancelled(i.userId, i.uploadId)) return this.refusal("upload_cancelled");
    return this.notFound();
  }

  private endedOf(key: string): Ended | undefined {
    const e = this.ended.get(key);
    if (e && e.at < this.now() - this.limits.maxAgeMs) {
      this.ended.delete(key);
      return undefined;
    }
    return e;
  }

  private expired(s: Session): boolean {
    const t = this.now();
    return t - s.lastAt > this.limits.idleMs || t - s.createdAt > this.limits.maxAgeMs;
  }

  /** A request of an upload that ended while it waited: how it ended (stored: it is no longer one under way). */
  private endedAnswer(s: Session) {
    return this.refusal(s.ended === undefined || s.ended === "file_ok" ? "upload_not_found" : s.ended);
  }

  /** Before a piece or the finish changes anything: ended meanwhile (how), a cancel of it on record, past its time. */
  private lookAgain(s: Session): BigOutcome<never> | undefined {
    if (s.ended) return this.endedAnswer(s);
    if (this.o.store.isCancelled(s.userId, s.uploadId)) return this.endWith(s, "upload_cancelled");
    if (this.expired(s)) return this.endWith(s, "upload_expired");
    return undefined;
  }

  /** Room for `hold` more bytes of unfinished uploads, and `size` of free space on top of the margin. */
  private room(hold: number, size: number): boolean {
    let held = 0;
    for (const s of this.sessions.values()) held += s.bytes + this.limits.pieceBytes;
    if (held + hold > this.limits.totalBytes) return false;
    const free = (this.o.freeBytes ?? volumeFree)(this.o.dataDir);
    return free >= this.limits.freeMargin + size;
  }

  /** Free space over the margin for one more piece, with every piece being received now (their bytes not yet in). */
  private pieceRoom(): boolean {
    const free = (this.o.freeBytes ?? volumeFree)(this.o.dataDir);
    return free >= this.limits.freeMargin + (this.receiving + 1) * this.limits.pieceBytes;
  }

  /** Every byte of `buf` written at `at` — a write may write fewer than asked; one that writes none is a failure. */
  private async writeAll(fh: FileHandle, buf: Buffer, at: number): Promise<void> {
    let done = 0;
    while (done < buf.length) {
      const n = await this.writeAt(fh, buf, done, buf.length - done, at + done);
      if (!(n > 0)) throw new Error("a piece's write made no progress");
      done += n;
    }
  }

  private inTurn<T>(s: Session, fn: () => Promise<T>): Promise<T> {
    const run = s.turn.then(fn, fn);
    s.turn = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** The upload ends now, if it has not already: the answer is how it ended — the first ending wins. */
  private endWith(s: Session, error: BigRefusal) {
    this.endNow(s, error);
    return this.refusal(s.ended === undefined || s.ended === "file_ok" ? error : s.ended);
  }

  /**
   * The one place an upload ends, at once, whatever ends it: out of the map (remembered as ended), the piece being
   * received stopped, its file gone (unless stored), its upload id free, its one log line.
   */
  private endNow(s: Session, how: BigRefusal | "file_ok", log = true): void {
    if (s.ended) return;
    s.ended = how;
    const key = keyOf(s.userId, s.uploadId);
    this.sessions.delete(key);
    this.ended.delete(key);
    this.ended.set(key, { how, at: this.now(), conversationId: s.conversationId });
    while (this.ended.size > ENDED_KEPT) this.ended.delete(this.ended.keys().next().value!);
    s.stop?.abort();
    if (how !== "file_ok") fs.rmSync(s.tmp, { force: true });
    this.o.store.releaseUpload(s.userId, s.uploadId);
    if (!log) return;
    if (how === "upload_expired") logEvent(this.o.log, "info", "file.upload_expired", { count: 1 });
    else this.logEnd(s, how, s.createdAt);
  }

  private logEnd(
    s: { userId: string; conversationId: string },
    how: BigRefusal | "file_ok",
    since: number,
  ): void {
    logEvent(this.o.log, how === "file_ok" ? "info" : "warn", "file.uploaded", {
      userId: s.userId,
      conversationId: s.conversationId,
      // `not_found` (the conversation went) is logged as the upload routes log it.
      fileCode: how === "not_found" ? "invalid_request" : how,
      durationMs: this.now() - since,
    });
  }
}

/** A client upload id (#376: a path parameter of the piece and finish routes). */
export const isUploadId = (id: string) => UPLOAD_ID.test(id);
