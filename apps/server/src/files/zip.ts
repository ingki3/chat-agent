import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  FILE_KINDS,
  FILE_LIMITS,
  ZIP_SKIP_REASONS,
  type FileKind,
  type ZipError,
  type ZipSkipped,
  type ZipSkipReason,
} from "@agentlee/shared";
import { runIsolated, type RunIsolatedOptions, type RunResult } from "../isolation/sandbox.js";
import { makeScratchDir, sweepScratch } from "../media/speech-audio.js";
import { removeTree } from "../python/service.js";
import { scrubKnown } from "../secrets/known.js";
import { storagePaths } from "../storage/paths.js";
import { contentMatches } from "./detect.js";
import { EXTRACT_LIMITS, EXTRACT_WORKER_DIR } from "./extract.js";
import { cleanName, FileLimitError, UploadCancelledError, type FileRow, type FileStore } from "./store.js";

/**
 * Zips (#372): a zip dropped, picked with 📎 or pasted is unpacked by the server and each entry of a supported kind
 * becomes a conversation file of its own; the zip itself is never kept. The work (`extract/unzip.mjs`) runs in the
 * sandbox with one folder to write — the entries it takes, under their place in the zip — and reads the archive with
 * the extractor's checked ZIP reader (D1). Back here every entry gets an upload's checks (size, content against its
 * extension), an upload's name rules (`cleanName`, known secrets masked) and, all together, one transaction that
 * stores every entry or none — within the conversation's places, and not at all once its upload was cancelled.
 * Entries left out are listed with their reason. One deadline — the zip received + `ZIP_INTAKE.timeoutMs` — covers
 * the wait for a turn, the unpacking, the checks and the store.
 */
export const ZIP_INTAKE = {
  timeoutMs: 60_000,
  /** Zips unpacked at once, server-wide: each run may use the extractor's memory (768 MB). */
  concurrent: 2,
  /** How often a run looks for its upload's cancel. */
  pollMs: 250,
  /** The run's answer: the list of entries (names of at most 1,024 characters, 5,000 entries). */
  maxOutputBytes: 32 * 1024 * 1024,
} as const;

export const UNZIP_WORKER_ENTRY = path.join(EXTRACT_WORKER_DIR, "unzip.mjs");

/** Extension → the kind its entry is stored as (every name a supported kind may end with). */
export const ZIP_KINDS: Readonly<Record<string, FileKind>> = Object.fromEntries(
  Object.entries(FILE_KINDS).flatMap(([kind, k]) => k.exts.map((e) => [e, kind as FileKind])),
);

export type UnzipJob = {
  path: string;
  out: string;
  bytes: number;
  kinds: Readonly<Record<string, FileKind>>;
  entryBytes: number;
};
export type UnzipEntry =
  | { i: number; name: string; kind: FileKind; bytes: number }
  | { i: number; name: string; skip: ZipSkipReason };
/** What the run answered: its entries, or a fixed code (and the ZIP reader's reason) — "timeout"/"aborted" here. */
export type UnzipResult = { ok: true; entries: UnzipEntry[] } | { ok: false; code: string; reason?: string };
export type UnzipRunner = (
  job: UnzipJob,
  o: { timeoutMs: number; signal: AbortSignal },
) => Promise<UnzipResult>;

export type ZipOutcome =
  | { ok: true; files: FileRow[]; skipped: ZipSkipped[] }
  | {
      ok: false;
      error: ZipError | "upload_cancelled";
      /** `zip_empty`: why each entry was left out. */
      skipped?: ZipSkipped[];
      /** `zip_no_room`: places left, and the files the zip holds. */
      remaining?: number;
      entries?: number;
    };

/** The ZIP reader's refusal (`ExtractError` code and reason) as the zip's error (#372 C9). */
export function zipErrorOf(code: string, reason: string | undefined): ZipError {
  if (code === "timeout") return "zip_timeout";
  if (code === "extract_path_escape") return "zip_path";
  if (code === "extract_too_large" || code === "limit") return "zip_too_large";
  if (code === "extract_zip_invalid") {
    if (reason === "encrypted") return "zip_encrypted";
    if (reason === "zip64" || reason === "split" || reason === "method") return "zip_unsupported";
    return "zip_damaged";
  }
  // No sandbox, a spawn failure, an answer that cannot be read: nothing about this zip.
  return "zip_unavailable";
}

/** The run's answer, read strictly: anything else is "unreadable". */
export function readUnzipAnswer(stdout: string): UnzipResult {
  try {
    const r = JSON.parse(stdout) as { ok?: unknown; entries?: unknown; code?: unknown; reason?: unknown };
    if (r.ok === false && typeof r.code === "string")
      return { ok: false, code: r.code, ...(typeof r.reason === "string" ? { reason: r.reason } : {}) };
    if (r.ok !== true || !Array.isArray(r.entries)) return { ok: false, code: "unreadable" };
    const entries: UnzipEntry[] = [];
    const places = new Set<number>();
    for (const e of r.entries as Record<string, unknown>[]) {
      // Each entry once, by its place in the zip (its file's name in the out folder).
      if (
        !Number.isInteger(e.i) ||
        (e.i as number) < 0 ||
        places.has(e.i as number) ||
        typeof e.name !== "string"
      )
        return { ok: false, code: "unreadable" };
      const i = e.i as number;
      places.add(i);
      if (typeof e.skip === "string" && (ZIP_SKIP_REASONS as readonly string[]).includes(e.skip))
        entries.push({ i, name: e.name, skip: e.skip as ZipSkipReason });
      else if (
        typeof e.kind === "string" &&
        Object.hasOwn(FILE_KINDS, e.kind) &&
        Number.isInteger(e.bytes) &&
        (e.bytes as number) > 0 &&
        (e.bytes as number) <= FILE_LIMITS.bytes
      )
        entries.push({ i, name: e.name, kind: e.kind as FileKind, bytes: e.bytes as number });
      else return { ok: false, code: "unreadable" };
    }
    return { ok: true, entries };
  } catch {
    return { ok: false, code: "unreadable" };
  }
}

/** The sandbox run of one unpacking: reads the one zip, writes only `out`, no network, no child processes. */
export function unzipRunOptions(job: UnzipJob, timeoutMs: number, node = fs.realpathSync(process.execPath)) {
  return {
    command: node,
    args: [UNZIP_WORKER_ENTRY],
    cwd: EXTRACT_WORKER_DIR,
    env: { AGENTLEE_UNZIP_WORKER: "1" },
    read: [job.path],
    write: [job.out],
    trusted: [EXTRACT_WORKER_DIR],
    network: "none",
    noFlagChanges: true,
    stdin: JSON.stringify(job),
    timeoutMs: Math.max(1, timeoutMs),
    maxRssBytes: EXTRACT_LIMITS.text.maxRssBytes,
    maxOutputBytes: ZIP_INTAKE.maxOutputBytes,
  } satisfies RunIsolatedOptions;
}

/** The default runner: the worker under `runIsolated` (macOS). */
export function sandboxedUnzipper(
  run: (o: RunIsolatedOptions) => Promise<RunResult> = runIsolated,
): UnzipRunner {
  return async (job, o) => {
    let r: RunResult;
    try {
      r = await run({ ...unzipRunOptions(job, o.timeoutMs), signal: o.signal });
    } catch {
      return { ok: false, code: "unavailable" };
    }
    if (r.killed === "timeout") return { ok: false, code: "timeout" };
    if (r.killed === "aborted") return { ok: false, code: "aborted" };
    if (r.killed === "memory" || r.killed === "output") return { ok: false, code: "limit" };
    if (r.killed) return { ok: false, code: "unavailable" };
    return readUnzipAnswer(r.stdout);
  };
}

/**
 * The worker in this process, without the sandbox — **tests and development only** (`extractorKind`: the
 * `ISOLATION_IN_PROCESS_FOR_TESTS` switch, never in production). Same job and limits inside the worker.
 */
export function inProcessUnzipper(): UnzipRunner {
  let worker: Promise<{ run: (job: UnzipJob) => Promise<unknown> }> | undefined;
  return async (job, o) => {
    try {
      worker ??= import(pathToFileURL(UNZIP_WORKER_ENTRY).href) as Promise<{
        run: (job: UnzipJob) => Promise<unknown>;
      }>;
      const w = await worker;
      if (o.signal.aborted) return { ok: false, code: "aborted" };
      return readUnzipAnswer(JSON.stringify(await w.run(job)));
    } catch (e) {
      const { code, reason } = e as { code?: unknown; reason?: unknown };
      return {
        ok: false,
        code: typeof code === "string" ? code : "extract_failed",
        ...(typeof reason === "string" ? { reason } : {}),
      };
    }
  };
}

/** Turns for zips: `take` waits for one until `deadline` (false: the deadline came first). */
class Turns {
  private free: number;
  private readonly waiting: (() => void)[] = [];
  constructor(n: number) {
    this.free = n;
  }
  take(deadline: number, now: () => number): Promise<boolean> {
    if (this.free > 0) {
      this.free--;
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const go = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(
        () => {
          const i = this.waiting.indexOf(go);
          if (i >= 0) this.waiting.splice(i, 1);
          resolve(false);
        },
        Math.max(0, deadline - now()),
      );
      this.waiting.push(go);
    });
  }
  give(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.free++;
  }
}

/**
 * The names a zip's files get (#372 C10): an upload's rules (`cleanName`), numbered where they meet, masked whole at
 * the end. Known secrets are masked first too, in the whole name as read — so cutting a long name to its 200
 * characters can never leave part of one behind.
 */
export function zipFileNames(decoded: readonly string[]): string[] {
  const used = new Set<string>();
  return decoded.map((raw) => {
    const base = cleanName(scrubKnown(raw)) || "file";
    for (let n = 1; ; n++) {
      // A name masked away entirely is `file`, numbered like any other.
      const shown =
        scrubKnown(n === 1 ? base : numbered(base, n)) || (n === 1 ? "file" : numbered("file", n));
      if (!used.has(shown)) {
        used.add(shown);
        return shown;
      }
    }
  });
}

/** `보고서 (2).pdf`: the number before the extension, the name cut so the whole stays within the length limit. */
function numbered(base: string, n: number): string {
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? Array.from(base.slice(dot)).slice(0, 12).join("") : "";
  const stem = Array.from(dot > 0 ? base.slice(0, dot) : base);
  const suffix = ` (${n})`;
  const room = FILE_LIMITS.nameChars - Array.from(ext).length - suffix.length;
  return stem.slice(0, Math.max(1, room)).join("") + suffix + ext;
}

/** A name left out, as the server shows names (masked before and after it is cut, as `zipFileNames`). */
const skippedName = (raw: string) => scrubKnown(cleanName(scrubKnown(raw))) || "file";

/**
 * A written entry, checked like an upload: a regular file of the size the run said (one link, not followed), its
 * content what its extension claims. Its SHA-256 as read. "bad": not what the run said it wrote.
 */
function inspect(file: string, bytes: number, kind: FileKind): { sha256: string } | "mismatch" | "bad" {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return "bad";
  }
  const hash = crypto.createHash("sha256");
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size !== bytes || bytes === 0 || bytes > FILE_LIMITS.bytes)
      return "bad";
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let read = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      read += n;
      hash.update(buf.subarray(0, n));
    }
    if (read !== bytes) return "bad";
  } finally {
    fs.closeSync(fd);
  }
  if (!contentMatches(file, kind)) return "mismatch";
  return { sha256: hash.digest("hex") };
}

export type ZipIntakeOptions = {
  dataDir: string;
  store: FileStore;
  runner: UnzipRunner;
  /** Called with every stored file, in zip order, once all of them are committed (app.ts queues the extraction). */
  onStored?: (row: FileRow) => void;
  now?: () => number;
};

export class ZipIntake {
  private readonly turns = new Turns(ZIP_INTAKE.concurrent);
  private readonly now: () => number;
  constructor(private readonly o: ZipIntakeOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Working folders an earlier process left (server start). */
  sweep(): boolean {
    return sweepScratch(this.o.dataDir, storagePaths(this.o.dataDir).zipScratch);
  }

  /**
   * Unpacks the zip received at `zip` (moved into a working folder, which goes again whatever happens) and stores
   * its entries. `receivedAt`: when the whole zip was in — the start of its 60 seconds.
   */
  async take(t: {
    userId: string;
    conversationId: string;
    uploadId: string;
    zip: string;
    bytes: number;
    receivedAt: number;
  }): Promise<ZipOutcome> {
    const deadline = t.receivedAt + ZIP_INTAKE.timeoutMs;
    const late = () => this.now() > deadline;
    const cancelled = () => this.o.store.isCancelled(t.userId, t.uploadId);
    let dir: string | undefined;
    let turn = false;
    let stored = false;
    try {
      if (cancelled()) return { ok: false, error: "upload_cancelled" };
      if (!(await this.turns.take(deadline, this.now))) return { ok: false, error: "zip_timeout" };
      turn = true;
      if (cancelled()) return { ok: false, error: "upload_cancelled" };
      if (late()) return { ok: false, error: "zip_timeout" };
      const input = (): string => {
        dir = makeScratchDir(this.o.dataDir, storagePaths(this.o.dataDir).zipScratch);
        fs.mkdirSync(path.join(dir, "in"), { mode: 0o700 });
        fs.mkdirSync(path.join(dir, "out"), { mode: 0o700 });
        const file = path.join(dir, "in", "archive.zip");
        fs.renameSync(t.zip, file);
        return file;
      };
      let archive: string;
      try {
        archive = input();
      } catch {
        // No working folder (a root that is not DATA_DIR's own, a full disk): nothing about this zip.
        return { ok: false, error: "zip_unavailable" };
      }
      const out = path.join(dir!, "out");
      // Its cancel stops the run (and frees its turn) as soon as it is seen.
      const stop = new AbortController();
      const watch = setInterval(() => {
        if (cancelled()) stop.abort();
      }, ZIP_INTAKE.pollMs);
      let r: UnzipResult;
      try {
        r = await this.o.runner(
          { path: archive, out, bytes: t.bytes, kinds: ZIP_KINDS, entryBytes: FILE_LIMITS.bytes },
          { timeoutMs: deadline - this.now(), signal: stop.signal },
        );
      } finally {
        clearInterval(watch);
      }
      if (stop.signal.aborted || cancelled()) return { ok: false, error: "upload_cancelled" };
      if (!r.ok) return { ok: false, error: zipErrorOf(r.code, r.reason) };
      const taken: { name: string; kind: FileKind; bytes: number; sha256: string; tmp: string }[] = [];
      const skipped: ZipSkipped[] = [];
      for (const e of [...r.entries].sort((a, b) => a.i - b.i)) {
        if ("skip" in e) {
          skipped.push({ name: skippedName(e.name), reason: e.skip });
          continue;
        }
        if (late()) return { ok: false, error: "zip_timeout" };
        const file = path.join(out, String(e.i));
        const got = inspect(file, e.bytes, e.kind);
        if (got === "bad") return { ok: false, error: "zip_unavailable" };
        if (got === "mismatch") skipped.push({ name: skippedName(e.name), reason: "mismatch" });
        else taken.push({ name: e.name, kind: e.kind, bytes: e.bytes, sha256: got.sha256, tmp: file });
      }
      if (!taken.length) return { ok: false, error: "zip_empty", skipped };
      const names = zipFileNames(taken.map((x) => x.name));
      if (late()) return { ok: false, error: "zip_timeout" };
      let rows: FileRow[];
      try {
        rows = await this.o.store.addAll({
          userId: t.userId,
          conversationId: t.conversationId,
          uploadId: t.uploadId,
          createdAt: this.now(),
          entries: taken.map((x, k) => ({ ...x, name: names[k]! })),
        });
      } catch (e) {
        if (e instanceof FileLimitError)
          return { ok: false, error: "zip_no_room", remaining: e.remaining ?? 0, entries: taken.length };
        if (e instanceof UploadCancelledError) return { ok: false, error: "upload_cancelled" };
        throw e;
      }
      stored = true;
      for (const row of rows)
        try {
          this.o.onStored?.(row);
        } catch {
          // Stored all the same: a file without its extraction row is queued at the next start (`resume`).
        }
      return { ok: true, files: rows, skipped };
    } finally {
      if (dir) removeTree(dir);
      if (turn) this.turns.give();
      // A cancel kept on record for a zip that was never stored is resolved now (the stored one took its own).
      if (!stored) this.o.store.takeCancel(t.userId, t.uploadId);
    }
  }
}
