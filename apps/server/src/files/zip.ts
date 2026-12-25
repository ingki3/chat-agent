import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  FILE_LIMITS,
  fileKindOf,
  isZipName,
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
import {
  cleanName,
  maskedName,
  FileLimitError,
  scrubName,
  StoreLateError,
  UploadCancelledError,
  type FileRow,
  type FileStore,
} from "./store.js";

/**
 * Zips (#372): a zip dropped, picked with 📎 or pasted is unpacked by the server and each entry of a supported kind
 * becomes a conversation file of its own; the zip itself is never kept. The work (`extract/unzip.mjs`) runs in the
 * sandbox, reading the archive with the extractor's checked ZIP reader (D1), in two runs: the zip's list first, then
 * — once the server has chosen by the shared rules (`fileKindOf`, `isZipName`, the upload limit) — the entries it
 * takes, written to the one folder the run may write, under their place in the zip. Back here every entry gets an
 * upload's checks (size, content against its extension), an upload's name rules (`maskedName`, inside the store's lock)
 * and, all together, one transaction that stores every entry or none — within the conversation's places, and not at
 * all once its upload was cancelled. Entries left out are listed with their reason. One deadline — the zip received
 * + `ZIP_INTAKE.timeoutMs` — covers the wait for a turn, both runs, the checks and the store (to the lock it takes).
 */
export const ZIP_INTAKE = {
  timeoutMs: 60_000,
  /** Zips unpacked at once, server-wide: each run may use the extractor's memory (768 MB). */
  concurrent: 2,
  /** How often an unpacking looks for its upload's cancel (a run seen cancelled is stopped). */
  pollMs: 250,
  /** A run's answer: the list of entries (names of at most 1,024 characters, 5,000 entries). */
  maxOutputBytes: 32 * 1024 * 1024,
} as const;

export const UNZIP_WORKER_ENTRY = path.join(EXTRACT_WORKER_DIR, "unzip.mjs");

/** One run of the worker: the zip's list, or the entries the server takes (`take`: their places in the zip). */
export type UnzipJob =
  | { mode: "list"; path: string; bytes: number }
  | { mode: "extract"; path: string; bytes: number; out: string; take: number[] };
/** An entry the list shows: its place in the zip, its name as a person reads it, its declared size. */
export type UnzipListed = { i: number; name: string; size: number };
/** An entry written: its place, and the bytes inflated. */
export type UnzipWritten = { i: number; bytes: number };
/** What a run answered — its list, what it wrote, or a fixed code (and the ZIP reader's reason). */
export type UnzipResult =
  | { ok: true; entries: UnzipListed[] }
  | { ok: true; written: UnzipWritten[] }
  | { ok: false; code: string; reason?: string };
export type UnzipRunner = (
  job: UnzipJob,
  o: { timeoutMs: number; signal: AbortSignal },
) => Promise<UnzipResult>;

/** Largest declared size a list may show: the reader's entry limit (`UNZIP_LIMITS` in the worker). */
const MAX_LISTED_BYTES = 256 * 1024 * 1024;

export type ZipOutcome =
  | { ok: true; files: FileRow[]; skipped: ZipSkipped[] }
  | {
      ok: false;
      /** `file_type_mismatch`: its first bytes are not a ZIP's (#372 C9). */
      error: ZipError | "upload_cancelled" | "file_type_mismatch";
      /** `zip_empty`: why each entry was left out. */
      skipped?: ZipSkipped[];
      /** `zip_no_room`: places left, and the files the zip holds. */
      remaining?: number;
      entries?: number;
    };

/**
 * The ZIP reader's refusal (`ExtractError` code and reason) as the zip's error (#372 C9): a name out of the archive, an
 * encrypted entry and a size, ratio or count limit keep a reason of their own; every other problem of its structure —
 * damaged, split, ZIP64, a duplicate path, another method — is one reason, `zip_unreadable` (spec v3, W7).
 */
export function zipErrorOf(code: string, reason: string | undefined): ZipError {
  if (code === "timeout") return "zip_timeout";
  if (code === "extract_path_escape") return "zip_path";
  if (code === "extract_too_large" || code === "limit") return "zip_too_large";
  if (code === "extract_zip_invalid") return reason === "encrypted" ? "zip_encrypted" : "zip_unreadable";
  // No sandbox, a spawn failure, an answer that cannot be read: nothing about this zip.
  return "zip_unavailable";
}

/**
 * What the app does with an entry the list shows (#372 C8), by the shared rules of an upload: a zip in it is not
 * unpacked, a kind the app does not take is left out, as is an empty entry or one larger than an upload (neither is
 * ever inflated); any other is taken as its kind. In this order — an empty `.exe` is "unsupported".
 */
export function entryVerdict(e: {
  name: string;
  size: number;
}): { kind: FileKind } | { skip: ZipSkipReason } {
  if (isZipName(e.name)) return { skip: "nested" };
  const kind = fileKindOf(e.name);
  if (!kind) return { skip: "unsupported" };
  if (e.size === 0) return { skip: "empty" };
  if (e.size > FILE_LIMITS.bytes) return { skip: "too_large" };
  return { kind };
}

/**
 * A run's answer, read strictly for its job: anything else is "unreadable". A list: each place once, a name and a
 * size the reader allows. Written: exactly the places asked for, each once, none larger than an upload.
 */
export function readUnzipAnswer(stdout: string, job: UnzipJob): UnzipResult {
  const unreadable = { ok: false as const, code: "unreadable" };
  try {
    const r = JSON.parse(stdout) as Record<string, unknown>;
    if (r.ok === false && typeof r.code === "string")
      return { ok: false, code: r.code, ...(typeof r.reason === "string" ? { reason: r.reason } : {}) };
    if (r.ok !== true) return unreadable;
    const places = new Set<number>();
    const place = (i: unknown): i is number => {
      if (!Number.isInteger(i) || (i as number) < 0 || places.has(i as number)) return false;
      places.add(i as number);
      return true;
    };
    const count = (n: unknown, min: number, max: number): n is number =>
      Number.isInteger(n) && (n as number) >= min && (n as number) <= max;
    if (job.mode === "list") {
      if (!Array.isArray(r.entries)) return unreadable;
      const entries: UnzipListed[] = [];
      for (const e of r.entries as Record<string, unknown>[]) {
        if (!place(e.i) || typeof e.name !== "string" || !count(e.size, 0, MAX_LISTED_BYTES))
          return unreadable;
        entries.push({ i: e.i, name: e.name, size: e.size });
      }
      return { ok: true, entries };
    }
    if (!Array.isArray(r.written)) return unreadable;
    const asked = new Set(job.take);
    const written: UnzipWritten[] = [];
    for (const w of r.written as Record<string, unknown>[]) {
      if (!place(w.i) || !asked.has(w.i) || !count(w.bytes, 1, FILE_LIMITS.bytes)) return unreadable;
      written.push({ i: w.i, bytes: w.bytes });
    }
    return written.length === asked.size ? { ok: true, written } : unreadable;
  } catch {
    return unreadable;
  }
}

/**
 * The sandbox run of one job: reads the one zip; an `extract` run writes only its `out` folder (a `list` run writes
 * nothing); no network, no child processes.
 */
export function unzipRunOptions(job: UnzipJob, timeoutMs: number, node = fs.realpathSync(process.execPath)) {
  return {
    command: node,
    args: [UNZIP_WORKER_ENTRY],
    cwd: EXTRACT_WORKER_DIR,
    env: { AGENTLEE_UNZIP_WORKER: "1" },
    read: [job.path],
    write: job.mode === "extract" ? [job.out] : [],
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
    return readUnzipAnswer(r.stdout, job);
  };
}

/**
 * The worker in this process, without the sandbox — **tests and development only** (`extractorKind`: the
 * `ISOLATION_IN_PROCESS_FOR_TESTS` switch, never in production). Same jobs and limits inside the worker.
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
      return readUnzipAnswer(JSON.stringify(await w.run(job)), job);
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

/** A ZIP's first bytes: a local file header, or an empty archive's end record. */
const ZIP_HEADS = [0x04034b50, 0x06054b50];
/** Whether a received file starts as a ZIP (#372 C9): its first four bytes, nothing else (spec v3). */
export function startsAsZip(file: string): boolean {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const head = Buffer.alloc(4);
    return fs.readSync(fd, head, 0, 4, 0) === 4 && ZIP_HEADS.includes(head.readUInt32LE(0));
  } finally {
    fs.closeSync(fd);
  }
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
 * The names a zip's files get (#372 C10): an upload's (`maskedName` — masked whole as read, cleaned, masked again),
 * numbered where they meet. The number goes in only after that mask: put in first, it would push the start of a value
 * away from the extension, right before which the rule finds it (#406). Masked once more with the number, by a file
 * name's rule (`scrubName`, #376 U1 review — the rule every answer and the list show a name by): the names are
 * different as they are shown. The store asks for them inside the file-write lock (`FileStore.addAll`'s `names`).
 */
export function zipFileNames(decoded: readonly string[]): string[] {
  const used = new Set<string>();
  return decoded.map((raw) => {
    const base = maskedName(raw);
    for (let n = 1; ; n++) {
      // A name masked away entirely is `file`, numbered like any other.
      const shown = scrubName(n === 1 ? base : numbered(base, n)) || (n === 1 ? "file" : numbered("file", n));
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
  /** Tests only (#372 review 2): called as each name left out is made ready to show (a test's clock moves there). */
  onLeftOutName?: () => void;
  /** Tests only (#372 review 3): called once the zip's first bytes are checked (a test's clock moves there). */
  onFormatChecked?: () => void;
};

export class ZipIntake {
  private readonly turns = new Turns(ZIP_INTAKE.concurrent);
  /** The intake's clock: the route reads a zip's `receivedAt` from it, right after the body is in (review 3). */
  readonly now: () => number;
  constructor(private readonly o: ZipIntakeOptions) {
    this.now = o.now ?? Date.now;
  }

  /** Working folders an earlier process left (server start). */
  sweep(): boolean {
    return sweepScratch(this.o.dataDir, storagePaths(this.o.dataDir).zipScratch);
  }

  /**
   * Checks the zip received at `zip` is one (its first bytes), unpacks it (moved into a working folder, which goes
   * again whatever happens) and stores its entries. `receivedAt`: when the whole zip was in (`now()` right after the
   * body: review 3) — the start of its 60 seconds, looked at after every step: the format check, the turn, each run,
   * each entry, the names left out, before the outcome, and by the store once it holds the lock (reviews 1–3).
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
    const timedOut: ZipOutcome = { ok: false, error: "zip_timeout" };
    const gone: ZipOutcome = { ok: false, error: "upload_cancelled" };
    const unavailable: ZipOutcome = { ok: false, error: "zip_unavailable" };
    let dir: string | undefined;
    let turn = false;
    let stored = false;
    let watch: ReturnType<typeof setInterval> | undefined;
    try {
      // A zip by its first bytes only (spec v3): anything else is not one, whatever its end holds.
      const isZip = startsAsZip(t.zip);
      this.o.onFormatChecked?.();
      if (!isZip) return { ok: false, error: "file_type_mismatch" };
      if (late()) return timedOut;
      if (cancelled()) return gone;
      if (!(await this.turns.take(deadline, this.now))) return timedOut;
      turn = true;
      if (cancelled()) return gone;
      if (late()) return timedOut;
      try {
        dir = makeScratchDir(this.o.dataDir, storagePaths(this.o.dataDir).zipScratch);
        fs.mkdirSync(path.join(dir, "in"), { mode: 0o700 });
        fs.mkdirSync(path.join(dir, "out"), { mode: 0o700 });
        fs.renameSync(t.zip, path.join(dir, "in", "archive.zip"));
      } catch {
        // No working folder (a root that is not DATA_DIR's own, a full disk): nothing about this zip.
        return unavailable;
      }
      const archive = path.join(dir, "in", "archive.zip");
      const out = path.join(dir, "out");
      // Its cancel stops a run (and frees its turn) once it is seen — looked for every `pollMs`.
      const stop = new AbortController();
      watch = setInterval(() => {
        if (cancelled()) stop.abort();
      }, ZIP_INTAKE.pollMs);
      const run = (job: UnzipJob) =>
        this.o.runner(job, { timeoutMs: deadline - this.now(), signal: stop.signal });

      // 1. Its list, and what the app takes of it.
      const listed = await run({ mode: "list", path: archive, bytes: t.bytes });
      if (stop.signal.aborted || cancelled()) return gone;
      if (late()) return timedOut;
      if (!listed.ok) return { ok: false, error: zipErrorOf(listed.code, listed.reason) };
      if (!("entries" in listed)) return unavailable;
      const skipped: { i: number; name: string; reason: ZipSkipReason }[] = [];
      const wanted: { i: number; name: string; size: number; kind: FileKind }[] = [];
      for (const e of [...listed.entries].sort((a, b) => a.i - b.i)) {
        if (late()) return timedOut;
        const verdict = entryVerdict(e);
        if ("skip" in verdict) skipped.push({ i: e.i, name: e.name, reason: verdict.skip });
        else wanted.push({ ...e, kind: verdict.kind });
      }
      /**
       * What was left out, in zip order, by the names the server shows (cleaned, known secrets masked) — made
       * before any outcome is decided or anything stored, its 60 seconds looked at for each name and once more at
       * the end (#372 review 2). Undefined: the time is over.
       */
      const leftOut = (): ZipSkipped[] | undefined => {
        const out: ZipSkipped[] = [];
        for (const x of [...skipped].sort((a, b) => a.i - b.i)) {
          if (late()) return undefined;
          this.o.onLeftOutName?.();
          out.push({ name: skippedName(x.name), reason: x.reason });
        }
        return late() ? undefined : out;
      };
      if (late()) return timedOut;
      if (!wanted.length) {
        const said = leftOut();
        return said ? { ok: false, error: "zip_empty", skipped: said } : timedOut;
      }

      // 2. The entries it takes, inflated and checked like uploads.
      const got = await run({
        mode: "extract",
        path: archive,
        bytes: t.bytes,
        out,
        take: wanted.map((w) => w.i),
      });
      if (stop.signal.aborted || cancelled()) return gone;
      if (late()) return timedOut;
      if (!got.ok) return { ok: false, error: zipErrorOf(got.code, got.reason) };
      if (!("written" in got)) return unavailable;
      const written = new Map(got.written.map((w) => [w.i, w.bytes]));
      const taken: { name: string; kind: FileKind; bytes: number; sha256: string; tmp: string }[] = [];
      for (const w of wanted) {
        if (late()) return timedOut;
        // Inflated to exactly its declared size (the reader stops at it and checks it).
        if (written.get(w.i) !== w.size) return unavailable;
        const file = path.join(out, String(w.i));
        const checked = inspect(file, w.size, w.kind);
        if (checked === "bad") return unavailable;
        if (checked === "mismatch") skipped.push({ i: w.i, name: w.name, reason: "mismatch" });
        else taken.push({ name: w.name, kind: w.kind, bytes: w.size, sha256: checked.sha256, tmp: file });
      }
      if (late()) return timedOut;
      const said = leftOut();
      if (!said) return timedOut;
      if (!taken.length) return { ok: false, error: "zip_empty", skipped: said };
      let rows: FileRow[];
      try {
        rows = await this.o.store.addAll({
          userId: t.userId,
          conversationId: t.conversationId,
          uploadId: t.uploadId,
          createdAt: this.now(),
          entries: taken,
          names: () => zipFileNames(taken.map((x) => x.name)),
          late,
        });
      } catch (e) {
        if (e instanceof FileLimitError)
          return { ok: false, error: "zip_no_room", remaining: e.remaining ?? 0, entries: taken.length };
        if (e instanceof UploadCancelledError) return gone;
        if (e instanceof StoreLateError) return timedOut;
        throw e;
      }
      stored = true;
      for (const row of rows)
        try {
          this.o.onStored?.(row);
        } catch {
          // Stored all the same: a file without its extraction row is queued at the next start (`resume`).
        }
      return { ok: true, files: rows, skipped: said };
    } finally {
      if (watch) clearInterval(watch);
      if (dir) removeTree(dir);
      if (turn) this.turns.give();
      // A cancel kept on record for a zip that was never stored is resolved now (the stored one took its own).
      if (!stored) this.o.store.takeCancel(t.userId, t.uploadId);
    }
  }
}
