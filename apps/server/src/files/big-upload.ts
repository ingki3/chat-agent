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
import {
  claimUpload,
  readBody,
  storeRefusal,
  uploadChecks,
  writeAll,
  type BodySink,
  type ReceiveResult,
  type WriteAt,
} from "./routes.js";
import { StoreLateError, UPLOAD_ID, type FileRow, type FileStore } from "./store.js";

/**
 * Big audio and video uploads (#376, spec v2): a file of up to `FILE_LIMITS.bigBytes` sent in pieces of
 * `FILE_LIMITS.pieceBytes` — a start (`start`), the pieces in order (`piece`), a finish (`finish`) — so no request
 * comes near Cloudflare's 100 MB limit. What is under way lives in this process only: a restart drops it, its bytes
 * going with `uploads-tmp/` at the next start (Q3 A, as an upload or a meeting recording cut off by a restart).
 *
 * - Every piece is read by the uploads' one body reader (`readBody`, D1) and written in place into the upload's file as
 *   it comes — at most its expected length (review 3: no temporary copy); it is taken once it is all in with its size
 *   and its SHA-256 the ones the browser sent, its bytes then added to the upload's running SHA-256. The same piece
 *   again is only hashed, never written (the same bytes: nothing changes; other bytes: the upload ends).
 * - The finish checks the whole file as an upload is checked (its content against its extension, `contentMatches`)
 *   and stores it through `FileStore.add` — the cancel on record, the upload id, the conversation's places, the name's
 *   cleaning and masking, the file-write lock: all as for an upload. Asked again (its answer lost on the way), it
 *   answers with the file stored.
 *
 * The state of an upload (#376 review 2 — one model, docs/ops.md §24.1):
 * - **Its id**: claimed first (`claimUpload`, shared with files and zips): one upload of an id at a time, a file, a zip
 *   or a big upload. A request that cannot claim it is refused and touches nothing of the upload that holds it — least
 *   of all its cancel's record, which only the id's holder resolves. The claim is given back when the upload ends.
 * - **Its end**: one path for every final outcome — stored, cancelled, past its time, its conversation deleted,
 *   refused at its start (once the id is its own), refused later: `endNow` (under way) and `endStart` (at the start)
 *   end it at once (out of the map, the piece being received stopped, its file gone, its id given back), log one
 *   `file.uploaded` line and remember how it ended for `maxAgeMs`. A request of it still under way short of its
 *   point of no return (its verdict's success — below), and any later request (a start sent again among them), is
 *   answered how it ended — never logged again; one past that point keeps the answer it was given. The memory is
 *   bounded: a start needs room for its own end (`endedPerUser`, ends and uploads under way together); without it the
 *   start is never taken — 429 `too_many_recent_uploads` (or `too_many_uploads` with three under way as well), neither
 *   remembered nor logged (review 3, spec ①②).
 * - **Its deadlines** (an hour after its last piece, 6 hours after its start — Q3 A): looked at again after every wait
 *   that may cross them — the piece's receive, its write in place (before its hash, count and time change), the fsync,
 *   the file-write lock (inside it) — and every `sweepMs` (which also stops a piece still coming in).
 * - **Its verdict** (U2 — one, `verdict`): ended meanwhile (how it ended), then past its time (410), then — a piece —
 *   the volume short (507); else it goes on. Given right after the last wait before each success, inside it: a new
 *   piece's hold of room and its taking (each in the room order, `space`, where the hold or the taking happens in the
 *   same step), a piece sent again (in the room order too), the finish (inside the file-write lock, as `store.add`'s
 *   `late` — only kept there; the upload is ended outside the lock). After that the answer stands: a wait still to
 *   come (letting a piece's room go) changes nothing — what ends the upload meanwhile shows at its next request.
 * - **Its room** (review 3: what is held is what is written): every unfinished upload holds its declared size of
 *   `totalBytes` (exactly that much fits — spec ③). A piece needs the margin plus what every piece being received still
 *   writes plus its own length before it writes, and the margin plus what the others still write once it is in, before
 *   any answer of success (a piece sent again too — review 4); each chunk it writes is counted off at once, its write
 *   and that counting being one step in the order every room decision takes (`space`). A piece cut off is cut back from
 *   the file before its room goes — when it cannot be, the upload ends (`upload_failed`, its file gone — review 4).
 * - Logs: `file.uploaded` once per upload — its fixed code, duration and ids (never a name, a size or a piece count);
 *   `file.upload_expired` (how many ended past their time) and `file.upload_dropped` (unfinished at start) with a count
 *   only.
 */
export const BIG_UPLOADS = {
  /** An unfinished upload is removed this long after its last piece (Q3 A)… */
  idleMs: 60 * 60_000,
  /** …and this long after its start, whatever comes. */
  maxAgeMs: 6 * 60 * 60_000,
  /** Unfinished big uploads one user may have at a time (tabs and devices together). */
  perUser: 3,
  /** Room for every unfinished upload on the server: the sum of their declared sizes (exactly this much fits — ③). */
  totalBytes: 4 * 1024 * 1024 * 1024,
  /** Free space the data volume keeps: a start needs its size on top of it, a piece needs it. */
  freeMargin: 2 * 1024 * 1024 * 1024,
  /** How often uploads nothing comes for are looked for (memory only). */
  sweepMs: 60_000,
  /**
   * Ends remembered per user, each for `maxAgeMs` (a late request is answered how its upload ended): a start needs room
   * for its own end — ends and uploads under way of that user together — else 429.
   */
  endedPerUser: 1000,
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
  too_many_recent_uploads: 429,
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

/** An upload that ended here: how, when, whose, in which conversation — a late request of it is answered so. */
type Ended = { how: BigRefusal | "file_ok"; at: number; userId: string; conversationId: string };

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
  writeAt?: WriteAt;
};

/** A piece being received: its length, and how much of it is written. */
type Piece = { expected: number; written: number };

/** What the one verdict found (U2): the upload ended meanwhile, its time past (410), the volume short (507). */
type Verdict = "ended" | "upload_expired" | "upload_disk_full";

const keyOf = (userId: string, uploadId: string) => `${userId}:${uploadId}`;

export class BigUploads {
  /** This process's id (#376): a later `upload_not_found` with another one means the server restarted meanwhile. */
  readonly boot = crypto.randomUUID();
  readonly limits: BigUploadLimits;
  private readonly sessions = new Map<string, Session>();
  /** How uploads ended here, for `maxAgeMs` each (keyed user and upload id) — at most `endedPerUser` a user. */
  private readonly ended = new Map<string, Ended>();
  /** Ends remembered, by user. */
  private readonly endedBy = new Map<string, number>();
  /** The pieces being received now (all uploads): their length and what each wrote so far. */
  private readonly writing = new Set<Piece>();
  /** The order of piece writes and room decisions (`space`). */
  private spaceTurn: Promise<void> = Promise.resolve();
  private readonly now: () => number;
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
   * `POST /api/conversations/:id/uploads` `{ uploadId, name, bytes }`.
   * - The same start again (its answer lost): the upload as it stands (200) — unless a cancel of it is on record (409)
   *   or its time ran out meanwhile (410), which end it.
   * - A start of an upload that ended here: how it ended (logged then, never again).
   * - A new one: the id's claim (`claimUpload`, shared with files and zips) — an id another upload holds is refused and
   *   nothing is remembered of it; from there the id is this upload's, and every refusal is its end (`endStart`:
   *   remembered, one log line, the claim given back): a cancel on record, the format, the size, a free place, not one
   *   that goes in pieces (`isBigUpload`: audio or video over the one-request limit), three unfinished uploads a user,
   *   the server's room and the volume's free space. Then its file and its session (201).
   * - The memory of ends is bounded: a user whose ends within `maxAgeMs` and uploads under way already fill
   *   `endedPerUser` gets 429 `too_many_recent_uploads` (`too_many_uploads` when three are under way as well) — the
   *   start never taken: neither remembered nor logged (spec ①②); every end that is remembered stays its time.
   */
  start(i: {
    userId: string;
    conversationId: string;
    uploadId: string;
    name: string;
    bytes: number;
  }): BigOutcome<BigUploadState> {
    // (A malformed id has no upload here, under way or ended: `claimUpload` refuses it — before anything else is
    // asked of it, its memory's bound among them — review 3.)
    const key = keyOf(i.userId, i.uploadId);
    const started = this.now();
    const s = this.sessions.get(key);
    if (s) {
      // Cancelled meanwhile (its record is resolved by this late start): it ends as a cancel does.
      if (this.o.store.takeCancel(i.userId, i.uploadId)) return this.endWith(s, "upload_cancelled");
      if (s.conversationId !== i.conversationId || s.name !== i.name || s.bytes !== i.bytes)
        return this.refusal("invalid_request");
      if (this.expired(s)) return this.endWith(s, "upload_expired");
      return { ok: true, status: 200, body: this.stateOf(s) };
    }
    const gone = this.endedOf(key);
    if (gone) {
      // The late start a cancel's record waited for resolves it — only as the id's holder (claimed: no other upload is
      // being received with it, whose record it may now be — review 2).
      if (gone.how === "upload_cancelled" && claimUpload(this.o.store, i.userId, i.uploadId) === "claimed")
        this.o.store.releaseUpload(i.userId, i.uploadId);
      return this.refusal(gone.how === "file_ok" ? "invalid_request" : gone.how);
    }
    let mine = 0;
    for (const x of this.sessions.values()) if (x.userId === i.userId) mine++;
    // With the id held, before its cancel's record is looked at: no room left to remember how this upload would end
    // (the bound — docs/ops.md §24.1, spec ①②). Refused as it is and never taken: neither remembered nor logged, so
    // the same start may come again later. Three under way as well: that limit's own answer wins.
    const claim = claimUpload(this.o.store, i.userId, i.uploadId, () =>
      this.endRoom(i.userId)
        ? undefined
        : mine >= this.limits.perUser
          ? ("too_many_uploads" as const)
          : ("too_many_recent_uploads" as const),
    );
    if (claim === "not_yours") return this.refusal("invalid_request");
    if (typeof claim === "object") return this.refusal(claim.refused);
    if (claim === "upload_cancelled") return this.endStart(i, "upload_cancelled", started);
    try {
      return this.startClaimed(i, key, started, mine);
    } catch (e) {
      // Thrown with the id this upload's (a read of the store failing): given back, nothing remembered (review 3).
      this.o.store.releaseUpload(i.userId, i.uploadId);
      throw e;
    }
  }

  /** A start with its id claimed: every refusal from here is its end (`endStart`); else its file and its session. */
  private startClaimed(
    i: { userId: string; conversationId: string; uploadId: string; name: string; bytes: number },
    key: string,
    started: number,
    mine: number,
  ): BigOutcome<BigUploadState> {
    // One upload id is one upload (#372 review 1): a file or a zip stored with it already — not this upload's.
    if (this.o.store.uploadTaken(i.userId, i.uploadId)) {
      this.o.store.releaseUpload(i.userId, i.uploadId);
      return this.refusal("invalid_request");
    }
    const kind = fileKindOf(i.name);
    const refusal = uploadChecks(this.o.store, {
      conversationId: i.conversationId,
      name: i.name,
      declared: i.bytes,
      accepts: () => kind !== undefined,
      max: this.limitOf(kind),
    });
    if (refusal) return this.endStart(i, refusal, started);
    if (i.bytes === 0) return this.endStart(i, "file_empty", started);
    // Only audio and video over the one-request limit go in pieces (D3 — the page's own rule): any other file, and
    // these up to that limit, is one request (`/files`).
    if (kind === undefined || !isBigUpload(i.name, i.bytes, this.limits.smallBytes))
      return this.endStart(i, "invalid_request", started);
    if (mine >= this.limits.perUser) return this.endStart(i, "too_many_uploads", started);
    if (!this.room(i.bytes)) return this.endStart(i, "upload_disk_full", started);
    const dir = this.o.store.paths.uploadsTmp;
    const tmp = path.join(dir, `${i.userId}.${i.uploadId}.big`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Its own name: one upload of one user has one file — no other upload holds this id (claimed above), so one left
      // over is stale.
      fs.rmSync(tmp, { force: true });
      fs.closeSync(fs.openSync(tmp, "wx", 0o600));
    } catch {
      fs.rmSync(tmp, { force: true });
      return this.endStart(i, "upload_failed", started);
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
      return i.seq < next ? this.pieceAgain(s, i, expected) : this.pieceIn(s, i, expected);
    });
  }

  /** The same piece again (its answer lost): only its hash is taken — nothing is written (the same bytes change nothing). */
  private async pieceAgain(
    s: Session,
    i: { seq: number; sha: string; body: Readable },
    expected: number,
  ): Promise<BigOutcome<{ received: number }> | "aborted"> {
    s.stop = new AbortController();
    let got: ReceiveResult;
    try {
      got = await readBody(i.body, this.limits.pieceBytes, null, s.stop.signal);
    } catch {
      return s.ended ? this.endedAnswer(s) : this.endWith(s, "upload_failed");
    } finally {
      s.stop = undefined;
    }
    const wrong = this.checkPiece(s, got, i.sha, expected);
    if (wrong) return wrong;
    // In only after its time (sent again across the hour): never answered as taken (Q3 A) — looked at before its bytes
    // are told apart, so a late piece is 410 whatever it holds.
    if (this.expired(s)) return this.endWith(s, "upload_expired");
    // Other bytes for a piece it has: the upload ends.
    if (s.shas[i.seq - 1] !== (got as { sha256: string }).sha256)
      return this.endWith(s, "upload_piece_conflict");
    // Its verdict after its wait in the room order (U2: its time was looked at only before it): ended, its time, the
    // volume — as for a new piece (review 4: the last piece sent again was 200 with the volume below the margin).
    const no = await this.space(() =>
      this.verdict(s, () => this.free() >= this.limits.freeMargin + this.toCome()),
    );
    if (no) return this.answerOf(s, no);
    return { ok: true, status: 200, body: { received: s.received } };
  }

  /**
   * The next piece, written in place as it comes in (review 3 — no temporary copy): at most its expected length is
   * written, each chunk counted off its room as it lands (`space` — no room decision falls between the two). Taken
   * only once it is all in, its hash right, its time not past and the volume still over the margin; its bytes go into
   * the upload's running SHA-256 only then. Not taken and the upload still on (the client cut it off): the file is cut
   * back to what was taken before the piece's room is let go, so the piece sent again needs its own length, no more.
   */
  private async pieceIn(
    s: Session,
    i: { seq: number; sha: string; body: Readable },
    expected: number,
  ): Promise<BigOutcome<{ received: number }> | "aborted"> {
    const p: Piece = { expected, written: 0 };
    // Its verdict after its wait in the room order (U2) — ended, its time, room on the volume for its length with what
    // the pieces being received still write — and its room held in that same step: nothing written past its time.
    const first = await this.space(() => {
      const no = this.verdict(s, () => this.free() >= this.limits.freeMargin + this.toCome() + expected);
      if (!no) this.writing.add(p);
      return no;
    });
    if (first) return this.answerOf(s, first);
    let fh: FileHandle | undefined;
    let taken = false;
    s.stop = new AbortController();
    try {
      try {
        this.o.fault?.("write");
        fh = await fs.promises.open(s.tmp, "r+");
      } catch {
        return s.ended ? this.endedAnswer(s) : this.endWith(s, "upload_failed");
      }
      const file = fh;
      const hash = s.hash.copy();
      const at = this.limits.pieceBytes * (i.seq - 1);
      const sink: BodySink = {
        keep: expected,
        write: (chunk) =>
          this.space(async () => {
            await writeAll(file, chunk, at + p.written, this.o.writeAt);
            hash.update(chunk);
            p.written += chunk.length;
          }),
        end: () => file.sync(),
        close: async () => {},
      };
      let got: ReceiveResult;
      try {
        got = await readBody(i.body, this.limits.pieceBytes, sink, s.stop.signal);
      } catch {
        // The disk refused it (a write, the fsync).
        return s.ended ? this.endedAnswer(s) : this.endWith(s, "upload_failed");
      }
      const wrong = this.checkPiece(s, got, i.sha, expected);
      if (wrong) return wrong;
      // Once it is in, its verdict after its last wait (the room order — U2): ended, its time (in only after it: written
      // meanwhile, never taken — Q3 A), the volume over the margin with what the other pieces still write. Taken in that
      // same step: its hash, count and time.
      const done = got as { sha256: string; bytes: number };
      const no = await this.space(() => {
        // One reading of the clock for both: its hour is from the time it was judged by (the look at the free space
        // between the two takes time — integration review 3).
        const t = this.now();
        const v = this.verdict(s, () => this.free() >= this.limits.freeMargin + this.toCome(p), t);
        if (v) return v;
        taken = true;
        s.hash = hash;
        s.shas.push(done.sha256);
        s.received += done.bytes;
        s.lastAt = t;
        return undefined;
      });
      if (no) return this.answerOf(s, no);
      return { ok: true, status: 200, body: { received: s.received } };
    } finally {
      s.stop = undefined;
      let cutFailed = false;
      await this.space(async () => {
        if (!taken && !s.ended && fh)
          try {
            await fh.truncate(s.received);
          } catch {
            cutFailed = true;
          }
        this.writing.delete(p);
      });
      await fh?.close().catch(() => {});
      // Not cut back (review 4): its bytes would stay, counted nowhere — the upload ends instead (its file goes).
      if (cutFailed) this.endNow(s, "upload_failed");
    }
  }

  /** A piece read whole: ended meanwhile (how), cut off, too large, not its length or not its hash. */
  private checkPiece(
    s: Session,
    got: ReceiveResult,
    sha: string,
    expected: number,
  ): BigOutcome<never> | "aborted" | undefined {
    // Ended while it came in (cancelled, past its time, its conversation deleted): its receive was stopped.
    if (s.ended) return this.endedAnswer(s);
    if (got === "aborted") return "aborted";
    if (got === "too_large") return this.endWith(s, "file_too_large");
    if (got.bytes !== expected) return this.endWith(s, "upload_piece_size");
    if (got.sha256 !== sha) return this.endWith(s, "upload_piece_hash");
    return undefined;
  }

  /**
   * `POST …/uploads/:uploadId/finish` — the whole file checked and stored (201). Asked again — after it was stored, or
   * while the first ask was storing it (its answer lost, or the page's deadline) — the file this big upload stored in
   * this conversation (200): only a file that came in pieces (audio or video over the one-request limit), never one a
   * plain upload stored with that id. Every piece must be in: a finish without them ends the upload (409).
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
      // After the fsync — a wait that may have crossed the deadline.
      if (s.ended) return this.endedAnswer(s);
      if (this.expired(s)) return this.endWith(s, "upload_expired");
      let matches: boolean;
      try {
        matches = contentMatches(s.tmp, s.kind);
      } catch {
        return this.endWith(s, "upload_failed");
      }
      if (!matches) return this.endWith(s, "file_type_mismatch");
      let row: FileRow;
      // Its verdict inside the file-write lock (U2): only kept there — the upload is ended outside it (U1: nothing else
      // in that step).
      const late: { no?: Verdict | undefined } = {};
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
          // Ended, or past its time, while it waited for the file-write lock (a backup): nothing is stored. True only
          // with a refusal (kept); its success is false.
          late: () => {
            late.no = this.verdict(s);
            return late.no !== undefined;
          },
        });
      } catch (e) {
        if (e instanceof StoreLateError && late.no) return this.answerOf(s, late.no);
        if (s.ended) return this.endedAnswer(s);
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

  /**
   * Uploads past their time (Q3 A) end — a piece still coming in is stopped — each with its one `file.uploaded` line,
   * and their count in `file.upload_expired`. Ends older than `maxAgeMs` are forgotten. How many uploads ended.
   */
  sweep(): number {
    let n = 0;
    for (const s of [...this.sessions.values()])
      if (this.expired(s)) {
        this.endNow(s, "upload_expired", false);
        n++;
      }
    const old = this.now() - this.limits.maxAgeMs;
    for (const [key, e] of this.ended) if (e.at < old) this.forget(key, e);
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

  /**
   * The file this big upload stored in this conversation, as a finish asked again answers (200) — only a file that
   * came in pieces (review 2: never a plain upload's file with that id).
   */
  private stored(i: { userId: string; conversationId: string; uploadId: string }) {
    const row = this.o.store.byUpload(i.userId, i.uploadId);
    return row &&
      row.conversationId === i.conversationId &&
      BIG_FILE_KINDS.has(row.kind) &&
      row.bytes > this.limits.smallBytes
      ? { ok: true as const, status: 200, body: { row, again: true } }
      : undefined;
  }

  /**
   * A piece or a finish of no upload under way: how it ended here, if it did (in this conversation); a cancel of it on
   * record (looked at, never resolved — that is for the id's holder: a late start, or an upload being received with
   * it); else unknown here — 404 with this server's `boot` (another `boot` than its start's: the server restarted
   * meanwhile).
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
      this.forget(key, e);
      return undefined;
    }
    return e;
  }

  /** Room to remember one more end of this user's (each upload under way will need one too). */
  private endRoom(userId: string): boolean {
    const old = this.now() - this.limits.maxAgeMs;
    if ((this.endedBy.get(userId) ?? 0) > 0)
      for (const [key, e] of this.ended) if (e.userId === userId && e.at < old) this.forget(key, e);
    let live = 0;
    for (const s of this.sessions.values()) if (s.userId === userId) live++;
    return (this.endedBy.get(userId) ?? 0) + live < this.limits.endedPerUser;
  }

  private remember(userId: string, key: string, how: BigRefusal | "file_ok", conversationId: string): void {
    const was = this.ended.get(key);
    if (was) this.forget(key, was);
    this.ended.set(key, { how, at: this.now(), conversationId, userId });
    this.endedBy.set(userId, (this.endedBy.get(userId) ?? 0) + 1);
  }

  private forget(key: string, e: Ended): void {
    if (!this.ended.delete(key)) return;
    const n = (this.endedBy.get(e.userId) ?? 1) - 1;
    if (n > 0) this.endedBy.set(e.userId, n);
    else this.endedBy.delete(e.userId);
  }

  private expired(s: Session, t = this.now()): boolean {
    return t - s.lastAt > this.limits.idleMs || t - s.createdAt > this.limits.maxAgeMs;
  }

  /** A request of an upload that ended while it waited: how it ended (stored: it is no longer one under way). */
  private endedAnswer(s: Session) {
    return this.refusal(s.ended === undefined || s.ended === "file_ok" ? "upload_not_found" : s.ended);
  }

  /**
   * The one verdict after a wait (U2 — docs/ops.md §24.1): ended meanwhile, then past its time (410), then — a piece,
   * given its `room` — the volume short (507); `undefined`: it goes on. Judged by the time `t`. Synchronous, and it ends
   * nothing (`answerOf` does, at the finish outside the file-write lock).
   */
  private verdict(s: Session, room?: () => boolean, t = this.now()): Verdict | undefined {
    if (s.ended) return "ended";
    if (this.expired(s, t)) return "upload_expired";
    if (room && !room()) return "upload_disk_full";
    return undefined;
  }

  /** A verdict's answer: how the upload ended, or its end now. */
  private answerOf(s: Session, no: Verdict) {
    return no === "ended" ? this.endedAnswer(s) : this.endWith(s, no);
  }

  /** Before a piece or the finish changes anything: ended meanwhile (how), a cancel of it on record, past its time. */
  private lookAgain(s: Session): BigOutcome<never> | undefined {
    if (s.ended) return this.endedAnswer(s);
    if (this.o.store.isCancelled(s.userId, s.uploadId)) return this.endWith(s, "upload_cancelled");
    if (this.expired(s)) return this.endWith(s, "upload_expired");
    return undefined;
  }

  /**
   * A new upload of `size` bytes fits: the declared sizes of the unfinished ones and its own within `totalBytes`
   * (exactly that much is taken — spec ③), and the volume has its size over the margin.
   */
  private room(size: number): boolean {
    let held = 0;
    for (const s of this.sessions.values()) held += s.bytes;
    if (held + size > this.limits.totalBytes) return false;
    return this.free() >= this.limits.freeMargin + size;
  }

  private free(): number {
    return (this.o.freeBytes ?? volumeFree)(this.o.dataDir);
  }

  /** What the pieces being received will still write (each: its length less what it wrote), but `except`. */
  private toCome(except?: Piece): number {
    let n = 0;
    for (const p of this.writing) if (p !== except) n += p.expected - p.written;
    return n;
  }

  /**
   * One step in the order every big piece's write and every room decision take (review 3): a chunk's write and its
   * counting off its piece's room are one step, so no decision falls between bytes reaching the volume and their being
   * counted.
   */
  private space<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.spaceTurn.then(fn);
    this.spaceTurn = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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
   * A start's final refusal, the id already this upload's (claimed): its end like any other — remembered, one log line,
   * the claim given back.
   */
  private endStart(
    i: { userId: string; conversationId: string; uploadId: string },
    how: BigRefusal,
    since: number,
  ) {
    this.remember(i.userId, keyOf(i.userId, i.uploadId), how, i.conversationId);
    this.o.store.releaseUpload(i.userId, i.uploadId);
    this.logEnd(i, how, since);
    return this.refusal(how);
  }

  /**
   * The one place an upload under way ends, at once, whatever ends it: out of the map, its end remembered, the piece
   * being received stopped, its file gone (unless stored), its upload id given back, its one `file.uploaded` line —
   * past its time too, then also counted in `file.upload_expired` (by the sweep, for all it ended at once).
   */
  private endNow(s: Session, how: BigRefusal | "file_ok", countExpired = true): void {
    if (s.ended) return;
    s.ended = how;
    const key = keyOf(s.userId, s.uploadId);
    this.sessions.delete(key);
    this.remember(s.userId, key, how, s.conversationId);
    s.stop?.abort();
    try {
      // A file that cannot be removed now goes with `uploads-tmp/` at the next start (24.2); the id is given back anyway.
      if (how !== "file_ok") fs.rmSync(s.tmp, { force: true });
    } catch {
      // (above)
    } finally {
      this.o.store.releaseUpload(s.userId, s.uploadId);
    }
    this.logEnd(s, how, s.createdAt);
    if (how === "upload_expired" && countExpired)
      logEvent(this.o.log, "info", "file.upload_expired", { count: 1 });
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
