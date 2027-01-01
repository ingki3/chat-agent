import crypto from "node:crypto";
import fs from "node:fs";
import type { FileHandle } from "node:fs/promises";
import type { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  BIG_UPLOAD_ERRORS,
  BigUploadStart,
  FILE_ERRORS,
  FILE_LIMITS,
  FILE_NAME_HEADER,
  PIECE_SHA_HEADER,
  UPLOAD_ID_HEADER,
  ZIP_ERRORS,
  fileKindOf,
  FileLocator,
  isZipName,
  parseLocParam,
  type FileError,
  type FileKind,
  type FileListResponse,
  type FileTextResponse,
  type FileViewResponse,
  type ZipError,
  type ZipUploadResponse,
} from "@agentlee/shared";
import { attachment } from "../artifacts/serve.js";
import { RAW_HEADERS } from "../artifacts/routes.js";
import type { ConversationStore } from "../conversations/store.js";
import { logEvent } from "../logging.js";
import { contentMatches } from "./detect.js";
import { toFileExtract, type FileExtracts } from "./extract.js";
import { segmentLocator, unitAddressOf, unitHashOf } from "./text.js";
import { resolveTarget, VIEW_LIMIT, VIEW_MAX, viewSegment, viewWindow } from "./viewer.js";
import { scrubKnownDeep } from "../secrets/known.js";
import { sharedWith, viewOf } from "../shares/projection.js";
import {
  FileLimitError,
  toUploadedFile,
  UPLOAD_ID,
  UploadCancelledError,
  UploadIdTakenError,
  type FileStore,
} from "./store.js";
import type { BigOutcome, BigUploads } from "./big-upload.js";
import type { ZipIntake, ZipOutcome } from "./zip.js";

/** Resource kind of one uploaded file: its uploader, and shared viewers whose projection holds it (#29). */
export const FILE_KIND = "file";
/** Resource kind of a conversation's file list: the owner's full list; a shared viewer's projected one (#29). */
export const CONVERSATION_FILES_KIND = "conversation-files";

/**
 * Outcome codes of an upload, logged as `fileCode` — a big upload's own too (#376) — (observability/policy.ts keeps the
 * same list).
 */
export const FILE_CODES = [
  "file_ok",
  "file_aborted",
  "invalid_request",
  ...FILE_ERRORS,
  ...BIG_UPLOAD_ERRORS,
] as const;
/** Outcome codes of a zip (#372), logged as `zipCode` (observability/policy.ts keeps the same list). */
export const ZIP_CODES = [
  "zip_ok",
  "file_aborted",
  "invalid_request",
  ...FILE_ERRORS,
  ...ZIP_ERRORS,
] as const;

/**
 * Kinds a browser may show in the page (`?inline=1`): raster images (PNG, JPG, WebP) and audio (M4A, AAC, MP3, WAV —
 * the chat's `<audio>` player, #238). Everything else — PDF, office files, text, video — is always a download;
 * active content (SVG, HTML, XML) is not even accepted (FILE_KINDS). The one exception (#238 stage 3): an MP4 that a
 * video job checked and stored (`FileStore.isVerifiedVideo`) plays in the card's `<video>` — never an uploaded one.
 */
export const INLINE_KINDS: ReadonlySet<FileKind> = new Set([
  "png",
  "jpg",
  "webp",
  "m4a",
  "aac",
  "mp3",
  "wav",
]);
/**
 * CSP of every served original: nothing in it may run or load anything, and it gets an opaque origin. An image or
 * an audio file opened on its own is drawn by the browser's own viewer, which loads that one file (`img-src`,
 * `media-src` 'self'); nothing else.
 */
export const FILE_CSP =
  "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

/**
 * A single `Range: bytes=…` of a file of `size` bytes: `{start, end}` (inclusive), "unsatisfiable" (416), or
 * undefined (no header, several ranges, or one that does not parse — then the whole file is sent).
 */
export function byteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | "unsatisfiable" | undefined {
  if (typeof header !== "string") return undefined;
  // The unit is case-insensitive (RFC 9110 §14.1); numbers may have leading zeros and any length.
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  if (!m[1]) {
    // A suffix: the last N bytes (more than the file: all of it).
    const n = bounded(m[2]!, size);
    if (n === 0 || size === 0) return "unsatisfiable";
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = bounded(m[1], size);
  const end = m[2] ? bounded(m[2], size) : size - 1;
  if (m[2] && !lessOrEqual(m[1], m[2])) return undefined;
  if (start >= size) return "unsatisfiable";
  return { start, end: Math.min(end, size - 1) };
}

/** A decimal string as a number, or `size` when it is larger than `size` (never an unsafe integer). */
function bounded(digits: string, size: number): number {
  const d = digits.replace(/^0+(?=\d)/, "");
  if (d.length > String(size).length) return size;
  const n = Number(d);
  return n > size ? size : n;
}

/** Whether decimal `a` ≤ decimal `b`, compared as strings (no overflow). */
function lessOrEqual(a: string, b: string): boolean {
  const x = a.replace(/^0+(?=\d)/, "");
  const y = b.replace(/^0+(?=\d)/, "");
  return x.length !== y.length ? x.length < y.length : x <= y;
}

const ERROR_STATUS: Record<FileError | "invalid_request", number> = {
  file_too_large: 413,
  too_many_files: 409,
  file_type_unsupported: 415,
  file_type_mismatch: 415,
  file_empty: 400,
  file_attached: 409,
  upload_cancelled: 409,
  too_many_cancels: 429,
  invalid_request: 400,
};

const ZIP_STATUS: Record<ZipError, number> = {
  zip_path: 422,
  zip_encrypted: 422,
  zip_unreadable: 422,
  zip_too_large: 422,
  zip_empty: 422,
  zip_no_room: 409,
  zip_timeout: 422,
  zip_unavailable: 503,
};

export type ReceiveResult = { bytes: number; sha256: string } | "too_large" | "aborted";

/**
 * Where a body's bytes go while `readBody` reads it (#376 review 3). `write` stores one chunk — the reader holds the
 * body until it is done; `end` makes it durable once the body is all in; `close` lets go of what it holds when the body
 * stops early or fails. At most `keep` bytes are handed to it: past that the body is still counted and hashed (its
 * size and hash answer for it), up to the reader's `max`.
 */
export type BodySink = {
  keep: number;
  write: (chunk: Buffer) => Promise<void>;
  end: () => Promise<void>;
  close: () => Promise<void>;
  /** Fails by itself (its file could not be made): the read ends at once (review 4 — not when more of the body comes). */
  failed?: Promise<Error>;
};

/**
 * The uploads' one body reader (#22; a zip's, #372; a big upload's pieces, #376): counts and hashes the body as it
 * comes — never holding it in memory — and hands at most `sink.keep` bytes to `sink` (no sink: only counted and hashed,
 * a piece sent again). Over `max`: stops reading at once ("too_large"); the caller answers and closes the connection,
 * so the rest is never received. `signal` (a big upload ended): stops the same way ("aborted") — the connection stays
 * to carry the answer. Settles only once the sink is done with every write and has let go: a caller removing the file
 * never races a write.
 */
export function readBody(
  src: Readable,
  max: number,
  sink: BodySink | null,
  signal?: AbortSignal,
): Promise<ReceiveResult> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    let bytes = 0;
    let kept = 0;
    let settled = false;
    let failed: Error | undefined;
    /** The sink's writes, one after the other. */
    let writes: Promise<void> = Promise.resolve();
    const detach = () => {
      signal?.removeEventListener("abort", onAbort);
      src.off("data", onData);
      src.off("end", onEnd);
      src.off("error", onAbort);
      src.off("aborted", onAbort);
      src.off("close", onClose);
    };
    const settle = (r: ReceiveResult | Error) => {
      if (settled) return;
      settled = true;
      detach();
      if (typeof r === "string") src.pause();
      void (async () => {
        await writes;
        let out: ReceiveResult | Error = failed ?? r;
        if (typeof out === "object" && !(out instanceof Error)) {
          try {
            await sink?.end();
          } catch (e) {
            out = e as Error;
          }
        }
        if (typeof out === "string" || out instanceof Error) await sink?.close().catch(() => {});
        if (out instanceof Error) reject(out);
        else resolve(out);
      })();
    };
    const onData = (chunk: Buffer) => {
      bytes += chunk.length;
      // The limit is checked before anything of the chunk is stored: never more than `max` bytes are read.
      if (bytes > max) return settle("too_large");
      hash.update(chunk);
      if (!sink || kept >= sink.keep) return;
      const part = kept + chunk.length <= sink.keep ? chunk : chunk.subarray(0, sink.keep - kept);
      kept += part.length;
      src.pause();
      writes = writes
        .then(() => sink.write(part))
        .then(
          () => {
            if (!settled) src.resume();
          },
          (e: unknown) => {
            failed ??= e as Error;
            settle(e as Error);
          },
        );
    };
    const onEnd = () => {
      void writes.then(() => settle({ bytes, sha256: hash.digest("hex") }));
    };
    const onAbort = () => settle("aborted");
    const onClose = () => {
      if (!src.readableEnded) settle("aborted");
    };
    // Gone before it was read (the client left while the request waited its turn): its events have passed.
    if (signal?.aborted || (src.destroyed && !src.readableEnded)) return settle("aborted");
    void sink?.failed?.then((e) => {
      failed ??= e;
      settle(e);
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    src.on("data", onData);
    src.on("end", onEnd);
    src.on("error", onAbort);
    src.on("aborted", onAbort);
    src.on("close", onClose);
    src.resume();
  });
}

/** A body into `dest`, a new owner-only temporary file, made durable once it is all in (a one-request upload, a zip). */
function newFileSink(dest: string): BodySink {
  const out = fs.createWriteStream(dest, { flags: "wx", mode: 0o600 });
  let error: Error | undefined;
  out.on("error", (e) => (error ??= e));
  return {
    keep: Number.POSITIVE_INFINITY,
    failed: new Promise<Error>((res) => out.once("error", res)),
    write: (chunk) =>
      new Promise((res, rej) => {
        if (error) return rej(error);
        out.write(chunk, (e) => (e ? rej(e) : res()));
      }),
    end: () =>
      new Promise((res, rej) => {
        const done = () => {
          if (error) return rej(error);
          try {
            // Durable before it is renamed into the store and a row points at it. The descriptor is closed whatever
            // fsync says (review #102: an ENOSPC left it open, holding the space of the removed temp file).
            const fd = fs.openSync(dest, "r");
            try {
              fs.fsyncSync(fd);
            } finally {
              fs.closeSync(fd);
            }
            res();
          } catch (e) {
            rej(e as Error);
          }
        };
        if (out.closed) return done();
        out.once("close", done);
        out.end();
      }),
    close: () =>
      new Promise((res) => {
        if (out.closed) return res();
        out.once("close", () => res());
        out.destroy();
      }),
  };
}

/**
 * Streams the request body into `dest` (created new, owner-only) — `readBody` with a new file as its sink: never more
 * than `max` bytes are written ("too_large" past them) and the body is never held in memory.
 */
export function receive(
  src: Readable,
  dest: string,
  max: number,
  signal?: AbortSignal,
): Promise<ReceiveResult> {
  return readBody(src, max, newFileSink(dest), signal);
}

/** One write of `length` bytes of `buf` from `offset` at `position`: the bytes it wrote (it may write fewer). */
export type WriteAt = (
  fh: FileHandle,
  buf: Buffer,
  offset: number,
  length: number,
  position: number,
) => Promise<number>;

const writeOnce: WriteAt = async (fh, buf, offset, length, position) =>
  (await fh.write(buf, offset, length, position)).bytesWritten;

/** Every byte of `buf` written at `at` (#376 review 1): a write may write fewer than asked; one that writes none fails. */
export async function writeAll(
  fh: FileHandle,
  buf: Buffer,
  at: number,
  writeAt: WriteAt = writeOnce,
): Promise<void> {
  let done = 0;
  while (done < buf.length) {
    const n = await writeAt(fh, buf, done, buf.length - done, at + done);
    if (!(n > 0)) throw new Error("a write made no progress");
    done += n;
  }
}

/** A body an upload route took in (#22; a zip's too, #372): who sent it where, and the temporary file it is in. */
type Received = { userId: string; conversationId: string; uploadId: string; name: string; tmp: string } & {
  bytes: number;
  sha256: string;
};
type Refusal = FileError | "invalid_request";

/**
 * The upload id's claim — the first thing every upload does with its id (#22; a zip, #372; a big upload's start,
 * #376 — one rule for all three, D1; review 2 of #376):
 * - "not_yours": a malformed id, or one another upload is being received with right now (a file, a zip or a big
 *   upload — `FileStore.reserveUpload`). Nothing of that other upload is touched: least of all its cancel's record,
 *   which belongs to it.
 * - `{ refused }`: `gate` (run with the id held, before its cancel's record is looked at — a big upload's memory of
 *   ends being full, review 3) refused it; the claim is given back.
 * - "upload_cancelled": the id is now this upload's, and a cancel of it is on record — resolved by this, the upload it
 *   was for (the claim is already given back).
 * - "claimed": the id is this upload's until it is given back (`FileStore.releaseUpload`) when the upload ends.
 * Whatever throws once the id is held gives it back (review 3: a failed read of the cancel's record left it held).
 */
export function claimUpload<R extends string = never>(
  store: FileStore,
  userId: string,
  uploadId: string,
  gate?: () => R | undefined,
): "not_yours" | "upload_cancelled" | "claimed" | { refused: R } {
  if (!UPLOAD_ID.test(uploadId) || !store.reserveUpload(userId, uploadId)) return "not_yours";
  let held = true;
  try {
    const refused = gate?.();
    if (refused !== undefined) return { refused };
    if (store.takeCancel(userId, uploadId)) return "upload_cancelled";
    held = false;
    return "claimed";
  } finally {
    if (held) store.releaseUpload(userId, uploadId);
  }
}

/**
 * The checks an upload makes before its body, once its id is claimed (#22; a zip's, #372; a big upload's start,
 * #376 — one set, D1): the format the route takes, the declared size against `max`, a free place (the store checks it
 * again). Undefined when it may come in.
 */
export function uploadChecks(
  store: FileStore,
  i: {
    conversationId: string;
    name: string;
    declared: number | undefined;
    accepts: (name: string) => boolean;
    max: number;
  },
): Refusal | undefined {
  if (!i.accepts(i.name)) return "file_type_unsupported";
  if (i.declared !== undefined && Number.isFinite(i.declared) && i.declared > i.max) return "file_too_large";
  // Early answer for the common case; the store checks again (concurrent uploads).
  if (store.placesTaken(i.conversationId) >= FILE_LIMITS.perConversation) return "too_many_files";
  return undefined;
}

/**
 * A store's refusal as the upload routes answer it (#22, #372, #376); "not_found" for a conversation that went while
 * the body came in, undefined for an error none of them answers.
 */
export function storeRefusal(e: unknown): Refusal | "not_found" | undefined {
  if (e instanceof FileLimitError) return "too_many_files";
  if (e instanceof UploadCancelledError) return "upload_cancelled";
  // The same upload id twice — as a file or as a zip (#372 review 1): a client error.
  if (e instanceof UploadIdTakenError || (e as { code?: unknown }).code === "SQLITE_CONSTRAINT_UNIQUE")
    return "invalid_request";
  if ((e as { code?: unknown }).code === "SQLITE_CONSTRAINT_FOREIGNKEY") return "not_found";
  return undefined;
}

const notFound = (reply: FastifyReply) =>
  reply.code(404).header("Cache-Control", "no-store").send({ error: "not_found" });

function decodeName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw || raw.length > 4096) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

/** The extension that goes into a download's name: the one the file had (it matched its kind). */
const nameParts = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0
    ? { base: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() }
    : { base: name, ext: "" };
};

/**
 * File API (#22):
 * - `POST /api/conversations/:id/files` — upload one file: the raw bytes as the body (`application/octet-stream`),
 *   the name in `X-File-Name` (percent-encoded UTF-8). Checks: type by extension, size (Content-Length, then while
 *   streaming), count (before, and atomically on insert), content matches the extension. 201 `UploadedFile`.
 * - `GET /api/conversations/:id/files` — the conversation's files (owner only)
 * - `GET /api/files/:id` — one file's metadata; `GET /api/files/:id/content` — the original, a download
 *   (`?inline=1`: a picture or a sound (`INLINE_KINDS`), or a video made here, in the page; nothing else is ever inline)
 * - `DELETE /api/files/:id` — an unsent file (409 `file_attached` once it went with a message)
 * - `GET /api/files/:id/extract?from=&limit=` — its extracted text with locators (#48), `FileTextResponse`
 * - `GET /api/files/:id/view?loc=&from=&to=&limit=` — the viewer's window of it and where `loc` is (#24), `FileViewResponse`
 */
export function registerFileRoutes(
  app: FastifyInstance,
  conversations: ConversationStore,
  store: FileStore,
  extracts?: FileExtracts,
  zips?: ZipIntake,
  bigs?: BigUploads,
): void {
  app.resources.register(FILE_KIND, (id) => {
    const f = store.get(id);
    return f
      ? {
          kind: FILE_KIND,
          id: f.id,
          ownerId: f.userId,
          // Conversation shares, and a shared document artifact's own file (#29).
          sharedWith: sharedWith(app, f.conversationId, (p) => p.files.has(f.id), false),
          scope: f.conversationId,
        }
      : undefined;
  });
  app.resources.register(CONVERSATION_FILES_KIND, (id) => {
    const c = conversations.get(id);
    return c
      ? {
          kind: CONVERSATION_FILES_KIND,
          id: c.id,
          ownerId: c.ownerId,
          sharedWith: sharedWith(app, c.id),
          scope: c.id,
        }
      : undefined;
  });

  const fail = (reply: FastifyReply, error: FileError | "invalid_request", close = false) => {
    reply.code(ERROR_STATUS[error]).header("Cache-Control", "no-store");
    // The rest of a refused body is not wanted: the connection closes once the answer is out.
    if (close) reply.header("Connection", "close");
    return reply.send({ error });
  };

  /** A big upload's answer (#376): its body, or `{ error, …extra }` with the refusal's status. */
  const bigAnswer = <T>(reply: FastifyReply, r: BigOutcome<T>, send: (body: T) => unknown, close = false) => {
    reply.code(r.status).header("Cache-Control", "no-store");
    if (r.ok) return reply.send(send(r.body));
    if (close) reply.header("Connection", "close");
    return reply.send({ error: r.error, ...r.extra });
  };

  app.get<{ Params: { id: string } }>(
    "/api/conversations/:id/files",
    { config: { resource: { kind: CONVERSATION_FILES_KIND, action: "read" } } },
    async (req, reply) => {
      const p = viewOf(app, req, { conversationId: req.params.id });
      if (p === null) return reply.code(403).header("Cache-Control", "no-store").send({ error: "forbidden" });
      // A youth account (#307 확정 3): no web picture's copy, in its own conversations either (a fork's).
      const all = store.list(req.params.id).filter((f) => store.webImageAllowed(req.ctx.user, f));
      // A shared viewer (#29): the projection's files only.
      const items = p
        ? all.filter((f) => p.files.has(f.id)).map((f) => app.sharing!.file(f, p))
        : all.map(toUploadedFile);
      return reply.header("Cache-Control", "no-store").send({ items } satisfies FileListResponse);
    },
  );

  /**
   * What every upload goes through before its own checks (#22; a zip too — one intake, #372 review 1): the body's
   * type, the name, the upload id's claim (`claimUpload` — given back when this request ends, however it ends), then
   * the format the route takes (`accepts`), the declared length and a free place (a zip: one at least — its files are
   * counted once it is open); then the body, streamed into a temporary file (50 MB at most, not empty). `taken` checks
   * and keeps what came, and answers; the temporary file goes afterwards whatever happened. Refusals go through
   * `refuse` — each route logs its own event.
   */
  const intake = async (
    req: FastifyRequest<{ Params: { id: string } }>,
    o: {
      accepts: (name: string) => boolean;
      refuse: (error: Refusal, close: boolean) => FastifyReply;
      aborted: () => FastifyReply;
      taken: (u: Received) => Promise<FastifyReply>;
    },
  ): Promise<FastifyReply> => {
    const userId = req.ctx.user!.id;
    const conversationId = req.params.id;
    const type = String(req.headers["content-type"] ?? "")
      .split(";")[0]!
      .trim()
      .toLowerCase();
    if (type !== "application/octet-stream") return o.refuse("invalid_request", true);
    const name = decodeName(req.headers[FILE_NAME_HEADER]);
    if (!name) return o.refuse("invalid_request", true);
    const uploadId = String(req.headers[UPLOAD_ID_HEADER] ?? "");
    // One upload id, one upload at a time (#376): another upload being received with it refuses this one — before
    // anything of that upload (its cancel's record) is looked at.
    const claim = claimUpload(store, userId, uploadId);
    if (claim === "not_yours") return o.refuse("invalid_request", true);
    if (claim === "upload_cancelled") return o.refuse("upload_cancelled", true);
    let tmp: string | undefined;
    try {
      const refusal = uploadChecks(store, {
        conversationId,
        name,
        declared: Number(req.headers["content-length"] ?? NaN),
        accepts: o.accepts,
        max: FILE_LIMITS.bytes,
      });
      if (refusal) return o.refuse(refusal, true);
      const body = req.body as Readable | undefined;
      if (!body || typeof body.on !== "function") return o.refuse("file_empty", false);
      // Inside: whatever fails from here on, the claim is given back below (#376 review 2).
      tmp = store.tempFile();
      const got = await receive(body, tmp, FILE_LIMITS.bytes);
      if (got === "too_large") return o.refuse("file_too_large", true);
      // The client went away mid-body: nobody reads this answer, but the request is finished properly.
      if (got === "aborted") return o.aborted();
      if (got.bytes === 0) return o.refuse("file_empty", false);
      return await o.taken({ userId, conversationId, uploadId, name, tmp, ...got });
    } finally {
      // The claim is given back even when its temporary file cannot be removed (review 3).
      try {
        if (tmp) fs.rmSync(tmp, { force: true });
      } finally {
        store.releaseUpload(userId, uploadId);
      }
    }
  };

  // The upload routes read their body themselves (streamed to disk): their own scope, with a parser that hands the
  // request stream over untouched. Fastify's body limit does not apply to them — `receive` enforces ours.
  void app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", (_req, payload, done) => done(null, payload));
    scope.post<{ Params: { id: string } }>(
      "/api/conversations/:id/files",
      { config: { resource: { kind: "conversation", action: "write" } } },
      async (req, reply) => {
        const started = Date.now();
        const done = (fileCode: (typeof FILE_CODES)[number], level: "info" | "warn" = "warn") =>
          logEvent(req.log, level, "file.uploaded", {
            userId: req.ctx.user!.id,
            conversationId: req.params.id,
            fileCode,
            durationMs: Date.now() - started,
          });
        const refuse = (error: Refusal, close: boolean) => {
          done(error);
          return fail(reply, error, close);
        };
        return intake(req, {
          accepts: (name) => fileKindOf(name) !== undefined,
          refuse,
          aborted: () => {
            done("file_aborted");
            return fail(reply, "invalid_request", true);
          },
          taken: async (u) => {
            const kind = fileKindOf(u.name)!;
            if (!contentMatches(u.tmp, kind)) return refuse("file_type_mismatch", false);
            try {
              const row = await store.add({ ...u, kind });
              done("file_ok", "info");
              // Its text is read in the background (#48); the file tools wait for it.
              extracts?.enqueue(row.id);
              return reply.code(201).header("Cache-Control", "no-store").send(toUploadedFile(row));
            } catch (e) {
              const refusal = storeRefusal(e);
              if (refusal === "not_found") return notFound(reply);
              if (refusal) return refuse(refusal, false);
              throw e;
            }
          },
        });
      },
    );

    // A zip (#372): the same intake as an upload, then `ZipIntake` — the zip file being one by its first bytes — unpacks
    // it: its entries become the conversation's files, all of them or none. 201 `ZipUploadResponse`.
    scope.post<{ Params: { id: string } }>(
      "/api/conversations/:id/zips",
      { config: { resource: { kind: "conversation", action: "write" } } },
      async (req, reply) => {
        // Fixed codes and counts only (#372): never a name, a size or a time of the zip or its entries.
        const done = (zipCode: (typeof ZIP_CODES)[number], counts?: { received: number; skipped: number }) =>
          logEvent(req.log, zipCode === "zip_ok" ? "info" : "warn", "file.zip", { zipCode, ...counts });
        const answer = (error: ZipError | Refusal, extra: Record<string, unknown> = {}, close = false) => {
          done(error);
          const status = (ZIP_STATUS as Record<string, number>)[error] ?? ERROR_STATUS[error as FileError];
          reply.code(status).header("Cache-Control", "no-store");
          if (close) reply.header("Connection", "close");
          return reply.send({ error, ...extra });
        };
        if (!zips) return answer("zip_unavailable");
        return intake(req, {
          accepts: isZipName,
          refuse: (error, close) => answer(error, {}, close),
          aborted: () => {
            done("file_aborted");
            return fail(reply, "invalid_request", true);
          },
          taken: async (u) => {
            // Its 60 seconds start now, right after the body is in: the format check is the intake's first step.
            const receivedAt = zips.now();
            let r: ZipOutcome;
            try {
              r = await zips.take({
                userId: u.userId,
                conversationId: u.conversationId,
                uploadId: u.uploadId,
                zip: u.tmp,
                bytes: u.bytes,
                receivedAt,
              });
            } catch (e) {
              // Nothing of the zip was stored.
              const refusal = storeRefusal(e);
              if (refusal === "not_found") {
                done("invalid_request");
                return notFound(reply);
              }
              if (refusal) return answer(refusal);
              throw e;
            }
            if (!r.ok) {
              const extra = {
                ...(r.skipped ? { skipped: r.skipped } : {}),
                ...(r.error === "zip_no_room" ? { remaining: r.remaining, entries: r.entries } : {}),
              };
              return answer(r.error, extra);
            }
            done("zip_ok", { received: r.files.length, skipped: r.skipped.length });
            return reply
              .code(201)
              .header("Cache-Control", "no-store")
              .send({ files: r.files.map(toUploadedFile), skipped: r.skipped } satisfies ZipUploadResponse);
          },
        });
      },
    );

    // A big upload's piece (#376): `seq` from 1, the raw bytes as the body (`FILE_LIMITS.pieceBytes` at most) and their
    // SHA-256 in `X-Piece-Sha256` — read with the uploads' one reader (`receive`) by `BigUploads.piece`.
    scope.put<{ Params: { id: string; uploadId: string; seq: string } }>(
      "/api/conversations/:id/uploads/:uploadId/pieces/:seq",
      { config: { resource: { kind: "conversation", action: "write" } } },
      async (req, reply) => {
        const type = String(req.headers["content-type"] ?? "")
          .split(";")[0]!
          .trim()
          .toLowerCase();
        const sha = String(req.headers[PIECE_SHA_HEADER] ?? "").toLowerCase();
        const seq = /^\d{1,6}$/.test(req.params.seq) ? Number(req.params.seq) : NaN;
        const raw = req.headers["content-length"];
        const declared = raw === undefined ? undefined : /^\d{1,12}$/.test(String(raw)) ? Number(raw) : NaN;
        const body = req.body as Readable | undefined;
        if (
          !bigs ||
          type !== "application/octet-stream" ||
          !UPLOAD_ID.test(req.params.uploadId) ||
          Number.isNaN(seq) ||
          !/^[0-9a-f]{64}$/.test(sha) ||
          Number.isNaN(declared) ||
          !body ||
          typeof body.on !== "function"
        )
          return fail(reply, "invalid_request", true);
        const r = await bigs.piece({
          userId: req.ctx.user!.id,
          conversationId: req.params.id,
          uploadId: req.params.uploadId,
          seq,
          declared,
          sha,
          body,
        });
        // The client went away mid-piece: nobody reads this answer (the piece is sent again; nothing changed).
        if (r === "aborted") return fail(reply, "invalid_request", true);
        return bigAnswer(reply, r, (b) => b, true);
      },
    );
  });

  // A big upload (#376): its start — `{ uploadId, name, bytes }` (201 its state; the same start again 200) — and its
  // finish (201 the file; asked again after it was stored, 200). Both JSON; the pieces are in the upload scope above.
  app.post<{ Params: { id: string } }>(
    "/api/conversations/:id/uploads",
    { config: { resource: { kind: "conversation", action: "write" } } },
    async (req, reply) => {
      const body = BigUploadStart.safeParse(req.body ?? {});
      if (!bigs || !body.success) return fail(reply, "invalid_request");
      const r = bigs.start({ userId: req.ctx.user!.id, conversationId: req.params.id, ...body.data });
      return bigAnswer(reply, r, (b) => b);
    },
  );
  app.post<{ Params: { id: string; uploadId: string } }>(
    "/api/conversations/:id/uploads/:uploadId/finish",
    { config: { resource: { kind: "conversation", action: "write" } } },
    async (req, reply) => {
      if (!bigs || !UPLOAD_ID.test(req.params.uploadId)) return fail(reply, "invalid_request");
      const r = await bigs.finish({
        userId: req.ctx.user!.id,
        conversationId: req.params.id,
        uploadId: req.params.uploadId,
      });
      return bigAnswer(reply, r, (b) => toUploadedFile(b.row));
    },
  );

  const read = { resource: { kind: FILE_KIND, action: "read" as const } };
  /**
   * A file's extraction as the routes show it. A web picture's copy (#307) is never extracted: a final `failed` /
   * `extract_web_image` — never `pending` (the viewer would wait for ever), never an OCR row that may exist.
   */
  const extractOf = (f: Parameters<typeof toFileExtract>[0]) =>
    store.isWebImage(f.id)
      ? { ...toFileExtract(f, undefined), status: "failed" as const, code: "extract_web_image" as const }
      : toFileExtract(f, extracts?.get(f.id));
  /** 답변 안 출처 이미지 (#307 확정 3): the one age rule (`FileStore.webImageAllowed`), the account as it is now. */
  const withheld = (req: { ctx: { user?: { youth?: unknown } | undefined } }, f: { id: string }) =>
    !store.webImageAllowed(req.ctx.user, f);
  app.get<{ Params: { id: string } }>("/api/files/:id", { config: read }, async (req, reply) => {
    const f = store.get(req.params.id)!;
    const p = viewOf(app, req, { fileIn: f.conversationId });
    if (p === null || (p && !p.files.has(f.id)) || withheld(req, f))
      return reply.code(403).header("Cache-Control", "no-store").send({ error: "forbidden" });
    return reply.header("Cache-Control", "no-store").send(p ? app.sharing!.file(f, p) : toUploadedFile(f));
  });

  app.get<{ Params: { id: string }; Querystring: { inline?: string } }>(
    "/api/files/:id/content",
    // No automatic HEAD: it would open the file for a body nobody reads.
    { config: read, exposeHeadRoute: false },
    async (req, reply) => {
      const f = store.get(req.params.id)!;
      // A shared viewer (#29): the loader let them in only for a file of their projection; checked again here.
      const p = viewOf(app, req, { fileIn: f.conversationId });
      if (p === null || (p && !p.files.has(f.id)) || withheld(req, f))
        return reply.code(403).header("Cache-Control", "no-store").send({ error: "forbidden" });
      // An MP4 only when it is a video job's checked result (#238 stage 3, review item 8): never an upload. Asked before
      // the file is opened (review r7: a failed read here leaves no descriptor open).
      const inline =
        req.query.inline === "1" &&
        (INLINE_KINDS.has(f.kind) || (f.kind === "mp4" && store.isVerifiedVideo(f.id)));
      // Checked folders only, never a link, a regular file of the size the row says (FileStore.open).
      const fd = store.open(f);
      if (fd === undefined)
        return reply.code(404).header("Cache-Control", "no-store").send({ error: "not_found" });
      const { base, ext } = nameParts(toUploadedFile(f).name);
      const disposition = attachment(base, ext || f.kind);
      reply
        .headers(RAW_HEADERS)
        .header("Content-Security-Policy", FILE_CSP)
        .header("Content-Disposition", inline ? disposition.replace(/^attachment/, "inline") : disposition)
        .header("Accept-Ranges", "bytes")
        .type(f.mediaType);
      // One byte range (#238: the chat's audio player seeks with it; iOS needs it to play) — after every check
      // above. Several ranges, or a header that does not parse, get the whole file (RFC 9110 lets a server ignore it).
      // `If-Range` asks for the range only if the file is unchanged — this route gives no validator (no ETag or
      // Last-Modified), so a conditional range always gets the whole file (RFC 9110 §13.1.5).
      const range = req.headers["if-range"] === undefined ? byteRange(req.headers.range, f.bytes) : undefined;
      if (range === "unsatisfiable") {
        fs.closeSync(fd);
        return reply.code(416).header("Content-Range", `bytes */${f.bytes}`).send();
      }
      if (range)
        return reply
          .code(206)
          .header("Content-Range", `bytes ${range.start}-${range.end}/${f.bytes}`)
          .header("Content-Length", String(range.end - range.start + 1))
          .send(fs.createReadStream("", { fd, autoClose: true, start: range.start, end: range.end }));
      return reply
        .header("Content-Length", String(f.bytes))
        .send(fs.createReadStream("", { fd, autoClose: true }));
    },
  );

  // The extracted text with locators (#48), a page of segments at a time — whoever may read the original.
  if (extracts)
    app.get<{ Params: { id: string }; Querystring: { from?: string; limit?: string } }>(
      "/api/files/:id/extract",
      { config: read },
      async (req, reply) => {
        const f = store.get(req.params.id)!;
        // The same check as the original (#29): a shared viewer for a file of their projection only.
        const p = viewOf(app, req, { fileIn: f.conversationId });
        if (p === null || (p && !p.files.has(f.id)) || withheld(req, f))
          return reply.code(403).header("Cache-Control", "no-store").send({ error: "forbidden" });
        const from = Math.max(0, Math.min(1e7, Number.parseInt(req.query.from ?? "0", 10) || 0));
        const limit = Math.max(1, Math.min(500, Number.parseInt(req.query.limit ?? "200", 10) || 200));
        const extract = extractOf(f);
        const rows = extract.status === "ok" ? extracts.segments(f.id, from, limit + 1) : [];
        return reply.header("Cache-Control", "no-store").send({
          extract,
          // Scrubbed with the secrets known now (`segments`), and once more as a whole (review #107).
          // Full matches only: the end of a unit is not where the text ends early (review #107 8차).
          items: scrubKnownDeep(
            rows.slice(0, limit).map((seg) => ({ locator: segmentLocator(f, seg), text: seg.text })),
            { tail: false },
          ),
          next: rows.length > limit ? rows[limit]!.seq : null,
        } satisfies FileTextResponse);
      },
    );

  // The file viewer (#24): a window of the extracted text with finer places, and where `loc` is. The same check
  // as the original (#29); for a shared viewer the citations that may make a range exact are their projection's.
  if (extracts)
    app.get<{
      Params: { id: string };
      Querystring: { loc?: string; cite?: string; from?: string; to?: string; limit?: string };
    }>("/api/files/:id/view", { config: read }, async (req, reply) => {
      const f = store.get(req.params.id)!;
      const p = viewOf(app, req, { fileIn: f.conversationId });
      if (p === null || (p && !p.files.has(f.id)) || withheld(req, f))
        return reply.code(403).header("Cache-Control", "no-store").send({ error: "forbidden" });
      const loc = req.query.loc === undefined ? undefined : parseLocParam(req.query.loc);
      if (req.query.loc !== undefined && !loc)
        return reply.code(400).header("Cache-Control", "no-store").send({ error: "invalid_request" });
      // `cite`: omitted, or one citation id — anything else (empty, too long, given twice) is refused.
      const citeRaw: unknown = req.query.cite;
      if (citeRaw !== undefined && (typeof citeRaw !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(citeRaw)))
        return reply.code(400).header("Cache-Control", "no-store").send({ error: "invalid_request" });
      const fromRaw = req.query.from === undefined ? undefined : Number.parseInt(req.query.from, 10);
      const from = fromRaw === undefined || !Number.isFinite(fromRaw) ? undefined : Math.max(0, fromRaw);
      const limit = Math.max(1, Math.min(VIEW_MAX, Number.parseInt(req.query.limit ?? "", 10) || VIEW_LIMIT));
      const extract = extractOf(f);
      const all = extract.status === "ok" ? extracts.segments(f.id, 0, Number.MAX_SAFE_INTEGER) : [];
      const items = all.map((seg) => viewSegment(f, seg));
      let target = null;
      if (loc) {
        // The citation the link opens (`cite`, #186 review 5·6차): the range is judged by that one alone — a link
        // naming none (an older link, or a copy whose row was not copied) opens at the unit only, never exact.
        const cite = req.query.cite;
        const cited =
          cite === undefined
            ? []
            : store.verifiedCitations(f.conversationId, f.id, cite).flatMap((c) => {
                // A shared viewer: only a citation of their projection.
                if (p && !p.citations.has(c.id)) return [];
                try {
                  const raw = JSON.parse(c.locator) as {
                    textHash?: unknown;
                    sheetNo?: unknown;
                  };
                  const l = FileLocator.safeParse(raw);
                  const textHash = typeof raw.textHash === "string" ? raw.textHash : undefined;
                  const sheetNo = typeof raw.sheetNo === "number" ? raw.sheetNo : undefined;
                  return l.success
                    ? [
                        {
                          locator: l.data,
                          quote: c.quote,
                          textHash,
                          unitHash: c.unitHash,
                          sheetNo,
                          snippet: c.snippet,
                        },
                      ]
                    : [];
                } catch {
                  return [];
                }
              });
        const units = new Map(
          all.map((s) => [s.seq, { hash: unitHashOf(s), sheetNo: unitAddressOf(f, s).sheetNo }] as const),
        );
        target = resolveTarget(f, extract, items, loc, cited, units);
      }
      const toRaw = req.query.to === undefined ? undefined : Number.parseInt(req.query.to, 10);
      const to = toRaw === undefined || !Number.isFinite(toRaw) ? undefined : Math.max(0, toRaw);
      const window = viewWindow(items, { from, to, limit, around: target?.seqs[0] });
      const body: FileViewResponse = {
        file: p ? app.sharing!.file(f, p) : toUploadedFile(f),
        extract,
        // Scrubbed with the secrets known now (`segments`), and once more as a whole (as `/extract`).
        items: scrubKnownDeep(window.items, { tail: false }),
        prev: window.prev,
        next: window.next,
        target,
      };
      return reply.header("Cache-Control", "no-store").send(body);
    });

  // Cancel by the client's upload id (review #102 6차): the caller's own uploads only — the id is looked up among
  // them, so another user's id is just "nothing there" (and is remembered as cancelled for the caller alone).
  app.delete<{ Params: { uploadId: string } }>(
    "/api/uploads/:uploadId",
    { config: { noResource: "the caller's own upload id, looked up among the caller's files only" } },
    async (req, reply) => {
      if (!UPLOAD_ID.test(req.params.uploadId)) return fail(reply, "invalid_request");
      // A big upload under way (#376): it stops and its pieces go at once — before the file-write lock below, which a
      // backup may hold for a while. A finish of it waiting for that lock is settled by the record made below.
      bigs?.cancel(req.ctx.user!.id, req.params.uploadId);
      const r = await store.cancelUpload(req.ctx.user!.id, req.params.uploadId);
      if (r === "attached") return fail(reply, "file_attached");
      if (r === "too_many") return fail(reply, "too_many_cancels");
      return reply.header("Cache-Control", "no-store").send({ ok: true });
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/files/:id",
    { config: { resource: { kind: FILE_KIND, action: "delete" } } },
    async (req, reply) => {
      if (!(await store.remove(req.params.id))) return fail(reply, "file_attached");
      return reply.header("Cache-Control", "no-store").send({ ok: true });
    },
  );
}
