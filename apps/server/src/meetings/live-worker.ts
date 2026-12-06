import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { AUDIO_DIR, type AudioEnv } from "../audio/packages.js";
import { modelsEnvVars, workFolders } from "../audio/runner.js";
import { spawnIsolated, type SpawnIsolatedOptions } from "../isolation/sandbox.js";
import { LIVE, type RawSegment } from "./provisional.js";

/**
 * 회의록 모드's resident provisional worker (#286 P1, review Q5): one Python process (`apps/server/audio/live.py`) that
 * loads Whisper (turbo) once, warms it up once and then answers one tail at a time — under the very profile of the
 * confirmed path's transcription step (`modelsOptions` in audio/runner.ts: `-I -S -B`, the fixed environment, no
 * network, no fork, the GPU, the pinned program folders read-only), started with the existing long-lived variant
 * `spawnIsolated` (own process group, memory monitor). Its folder is its generation's (`meeting-scratch/live-<gen>-…`):
 * `in/` holds the tails the server writes (owner-only, read-only to it), `py/` is its HOME and TMPDIR (its only write).
 *
 * The protocol (line JSON, fixed): requests on stdin, answers **on fd 3 only** (`extraPipes: 1`) — stdout and stderr
 * are drained and dropped. Every answer line is checked: its size in bytes (`LIVE.lineBytes`), its `id` and `gen`, its
 * times and texts. A request ends exactly once — an answer, an error, its budget, or the process gone; past its budget
 * or on a broken answer the process group is killed. `stop()` says whether its exit was seen within `LIVE.exitMs`
 * (`timeout` otherwise — PR #293 r1); `exited()` resolves only once it really was. A parent that goes away
 * closes stdin: the worker reads its end and leaves (and a later start's sweep removes any folder left).
 */

export const LIVE_ENTRY = path.join(AUDIO_DIR, "live.py");
/** The environment variable carrying the server's pid to live.py (its parent watch). */
export const LIVE_PARENT_ENV = "AGENTLEE_LIVE_PARENT";
/** In a generation's folder (the server's, never the worker's to write): who the worker is, for a later start to reap. */
export const LIVE_OWNER_FILE = "owner.json";

/** A process as `ps` shows it: its group, its start time (`lstart`), its command line. */
export type LiveProc = { pgid: number; started: string; command: string };
/** Reads a process: itself, `gone` (no such process), or `unknown` (`ps` could not tell — try again later). */
export type ProcRead = (pid: number) => LiveProc | "gone" | "unknown";

/** `ps -o pgid=,lstart=,command= -p <pid>` (no environment, 2 s at most). */
export function readProc(pid: number): LiveProc | "gone" | "unknown" {
  const r = spawnSync("/bin/ps", ["-o", "pgid=,lstart=,command=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 2000,
    env: {},
  });
  if (r.error || r.signal) return "unknown";
  const out = (r.stdout ?? "").replace(/\n+$/, "");
  if (!out.trim()) return r.status === 0 || r.status === 1 ? "gone" : "unknown";
  const m = /^\s*(\d+)\s+(\S+\s+\S+\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s(.*)$/s.exec(out);
  if (!m) return "unknown";
  return { pgid: Number(m[1]), started: m[2]!.replace(/\s+/g, " "), command: m[3]!.trim() };
}

/**
 * The last argument of every worker's command line (PR #293 r6): a random token of its own, ASCII only — live.py never
 * reads it. `ps` shows it as it is whatever the paths before it are (their encoding, their spaces), and no other process
 * can have it by chance.
 */
export const LIVE_TOKEN_ARG = "--agentlee-live=";
export const newLiveToken = () => crypto.randomBytes(16).toString("hex");

/** What the owner file says: the pid, its start time, and the worker's token. */
type Owner = { pid: number; started: string; token: string };

/** What a reaping found: the pids gone for good, the folders still to be told (`kept`), or the listing itself unread. */
export type Reaped = { killed: number[]; kept: string[]; unread: boolean };

/**
 * Workers a server that went away left running (PR #293 r4–r6 — the server side of the parent watch, which a decode
 * holding Python's lock could delay): at start, before the sweep, each generation folder's `owner.json` is read and that
 * process's group killed only when it is **the very process recorded**: the same pid, the same start time (a pid used
 * again is another process), the leader of its own group (it was started `detached`), and its command line's last
 * argument exactly its token. Never by a name pattern. A kill counts once that process is seen gone (the same pid and
 * start time no more).
 * `kept`: a folder whose process cannot be told yet — `ps` failed, the kill failed or is not seen done yet, its owner
 * file could not be read (only a missing file means "none") — its owner file stays; the caller protects it from the
 * sweep, starts no new worker, and tries again. `unread`: the folder list itself could not be read (the same, for all).
 * `only`: these folders alone.
 */
export function reapLeftWorkers(
  scratch: string,
  deps: { read?: ProcRead; kill?: (pgid: number) => void; only?: ReadonlySet<string> } = {},
): Reaped {
  const read = deps.read ?? readProc;
  const kill = deps.kill ?? ((pgid: number) => process.kill(-pgid, "SIGKILL"));
  const killed: number[] = [];
  const kept: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(scratch).filter((n) => n.startsWith("live-") && (!deps.only || deps.only.has(n)));
  } catch (e) {
    // No scratch folder at all: nothing to reap. Anything else: not told — every folder stays.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { killed, kept, unread: false };
    return { killed, kept: deps.only ? [...deps.only] : [], unread: true };
  }
  const ours = (p: LiveProc | "gone" | "unknown", o: Owner) =>
    typeof p === "object" &&
    p.pgid === o.pid &&
    p.started === o.started &&
    p.command.split(/\s+/).at(-1) === `${LIVE_TOKEN_ARG}${o.token}`;
  for (const n of names) {
    let raw: string;
    try {
      const fd = fs.openSync(
        path.join(scratch, n, LIVE_OWNER_FILE),
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
      );
      try {
        if (!fs.fstatSync(fd).isFile()) continue;
        raw = fs.readFileSync(fd, "utf8").slice(0, 4096);
      } finally {
        fs.closeSync(fd);
      }
    } catch (e) {
      // Only a missing file means "no worker recorded" (PR #293 r6); any other failure is tried again.
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") kept.push(n);
      continue;
    }
    let owner: Owner;
    try {
      const o = JSON.parse(raw) as Partial<Owner>;
      if (
        !Number.isSafeInteger(o.pid) ||
        typeof o.started !== "string" ||
        typeof o.token !== "string" ||
        !/^[0-9a-f]{32}$/.test(o.token)
      )
        continue;
      owner = o as Owner;
    } catch {
      continue; // not one of ours (we write it whole, once): nothing to reap
    }
    if (owner.pid <= 1 || owner.pid === process.pid) continue;
    const p = read(owner.pid);
    if (p === "unknown") {
      kept.push(n);
      continue;
    }
    if (!ours(p, owner)) continue;
    try {
      kill(owner.pid);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") kept.push(n);
      continue;
    }
    // Counted only once it is seen gone; not yet (or not told): tried again on the next pass.
    const after = read(owner.pid);
    if (after === "unknown" || ours(after, owner)) kept.push(n);
    else killed.push(owner.pid);
  }
  return { killed, kept, unread: false };
}

export type LiveAnswer =
  | { ok: true; segments: RawSegment[]; secs: number }
  /** `timeout`: past its budget (the process killed); `error`: the worker said it failed (it goes on); `exit`: gone. */
  | { ok: false; code: "timeout" | "error" | "exit" | "protocol" };

export interface LiveWorker {
  readonly gen: number;
  /** Starts the process and waits for its warm-up (`ready`) — false when it failed or `readyMs` passed (then stopped). */
  start(): Promise<boolean>;
  /** One tail (a WAV in its `in/` folder): its answer, within `budgetMs`. One at a time. */
  request(wav: string, language: string | null, budgetMs: number): Promise<LiveAnswer>;
  /**
   * Its process group killed: `exited` once its exit was seen, `timeout` when it was not within `LIVE.exitMs` (the
   * caller then keeps its folder and starts no next generation until `exited()`). Idempotent.
   */
  stop(): Promise<"exited" | "timeout">;
  /** Resolves once the process is really gone (at once when it never ran). */
  exited(): Promise<void>;
  alive(): boolean;
}

/** Makes the worker of one generation: its folder (`in/`, `py/`) and its warm-up WAV are the caller's. */
export type LiveWorkerFactory = (o: { env: AudioEnv; gen: number; dir: string; warm: string }) => LiveWorker;

/** The sandboxed process of one generation (exported for the profile tests): the transcription step's own rules. */
export function liveWorkerOptions(env: AudioEnv, dir: string, token = newLiveToken()): SpawnIsolatedOptions {
  const f = workFolders(dir);
  const { runtime, packages, models } = env;
  return {
    command: runtime.exe,
    // -I: no PYTHON* variables, no user site, no script folder on sys.path. -S: no site-packages. -B: no .pyc.
    args: ["-I", "-S", "-B", LIVE_ENTRY, `${LIVE_TOKEN_ARG}${token}`],
    cwd: f.py,
    // The server's pid (PR #293 r4): live.py watches it from its first line on — a server already gone is seen too.
    env: { ...modelsEnvVars(dir), [LIVE_PARENT_ENV]: String(process.pid) },
    read: [f.in],
    write: [f.py],
    trusted: [runtime.root, AUDIO_DIR, packages, models.stt],
    network: "none",
    noFlagChanges: true,
    gpu: true,
    maxRssBytes: LIVE.workerRssBytes,
    extraPipes: 1,
    // Libraries write to fd 2 before live.py points it at /dev/null: read and dropped, never logged.
    maxStderrBytes: 0,
  };
}

const Seg = z.object({
  start: z.number().finite().min(0).max(3600),
  end: z.number().finite().min(0).max(3600),
  text: z.string().max(4000),
});
const Ready = z.object({
  ready: z.boolean(),
  secs: z.number().finite().optional(),
  error: z.string().max(200).optional(),
});
const Answer = z.union([
  z.object({ id: z.number(), gen: z.number(), segments: z.array(Seg).max(500), secs: z.number().finite() }),
  z.object({ id: z.number().nullable(), gen: z.number().nullable(), error: z.string().max(200) }),
]);

/** What the worker needs of a child process (the real one from `spawnIsolated`; the tests' a fake). */
export type LiveChild = {
  pid?: number | undefined;
  stdin: Writable;
  stdout: Readable;
  stdio: readonly unknown[];
  on(ev: "exit", fn: () => void): unknown;
  on(ev: "error", fn: (e: Error) => void): unknown;
  kill(sig?: NodeJS.Signals): boolean;
};

export type LiveWorkerDeps = {
  /** Starts the sandboxed process (default `spawnIsolated`). */
  spawn?: (o: SpawnIsolatedOptions) => LiveChild;
  /** Kills the process group (default SIGKILL to `-pid`). */
  kill?: (child: LiveChild) => void;
  readyMs?: number;
  exitMs?: number;
  /** Reads a process (default `readProc`, `ps`): its start time for the owner file. */
  read?: ProcRead;
};

const killGroup = (child: LiveChild) => {
  try {
    if (!child.pid) throw new Error("no pid");
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
};

/**
 * Splits fd 3 into lines, each at most `max` bytes (its newline not counted) — a longer one, finished or not, is a
 * broken worker (`onOverflow`, once; nothing after it is read).
 */
export function lineReader(
  stream: Readable,
  max: number,
  onLine: (line: string) => void,
  onOverflow: () => void,
): void {
  let buf: Buffer = Buffer.alloc(0);
  let broken = false;
  stream.on("error", () => undefined);
  stream.on("data", (chunk: Buffer) => {
    if (broken) return;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      const nl = buf.indexOf(10);
      if ((nl < 0 ? buf.length : nl) > max) {
        broken = true;
        buf = Buffer.alloc(0);
        return onOverflow();
      }
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8");
      buf = buf.subarray(nl + 1);
      onLine(line);
    }
  });
}

class ProcessLiveWorker implements LiveWorker {
  private child: LiveChild | undefined;
  private dead = false;
  private onExit: (() => void)[] = [];
  /** The one consumer of the next answer line (the warm-up's, or a request's). */
  private next: ((line: string | Error) => void) | undefined;
  private nextId = 0;
  /** Its own token, the last argument of its command line (the reaping's proof it is this one — PR #293 r6). */
  private readonly token = newLiveToken();
  private stopping: Promise<"exited" | "timeout"> | undefined;
  private gonePromise: Promise<void> | undefined;

  constructor(
    readonly gen: number,
    private readonly env: AudioEnv,
    private readonly dir: string,
    private readonly warm: string,
    private readonly deps: LiveWorkerDeps,
  ) {}

  alive(): boolean {
    return !!this.child && !this.dead && !this.stopping;
  }

  private gone(): void {
    if (this.dead) return;
    this.dead = true;
    this.next?.(new Error("exit"));
    for (const f of this.onExit.splice(0)) f();
  }

  private kill(): void {
    if (this.child && !this.dead) (this.deps.kill ?? killGroup)(this.child);
  }

  /** `owner.json` written (0600, new): the pid, its start time as `ps` reads it, the command line. */
  private recordOwner(child: LiveChild): boolean {
    if (!child.pid) return false;
    const p = (this.deps.read ?? readProc)(child.pid);
    if (typeof p !== "object") return false;
    try {
      fs.writeFileSync(
        path.join(this.dir, LIVE_OWNER_FILE),
        JSON.stringify({ pid: child.pid, started: p.started, token: this.token } satisfies Owner),
        { mode: 0o600, flag: "wx" },
      );
      return true;
    } catch {
      return false;
    }
  }

  async start(): Promise<boolean> {
    if (this.child) return this.alive();
    const opts = liveWorkerOptions(this.env, this.dir, this.token);
    let child: LiveChild;
    try {
      child = (this.deps.spawn ?? spawnIsolated)(opts);
    } catch {
      // No sandbox here (not macOS), a hard link in an allowed folder: nothing ran.
      this.dead = true;
      return false;
    }
    this.child = child;
    // Only the process's own exit is its end (PR #293 r2): an `error` after it started (a signal that could not be sent)
    // is not — only one without a process (it never started) is.
    child.on("exit", () => this.gone());
    child.on("error", () => {
      if (!child.pid) this.gone();
    });
    // Who it is — its pid, its start time, the command line it was started with — for a later start to reap should this
    // server go away first (owner-only, in the server's part of the folder). Not recorded: not started (PR #293 r5).
    if (!this.recordOwner(child)) {
      void this.stop();
      return false;
    }
    child.stdout.on("error", () => undefined);
    child.stdout.resume();
    const fd3 = child.stdio[3] as Readable | undefined;
    if (!fd3) {
      void this.stop();
      return false;
    }
    lineReader(
      fd3,
      LIVE.lineBytes,
      (line) => this.next?.(line),
      () => {
        this.next?.(new Error("protocol"));
        this.kill();
      },
    );
    // The answers' pipe ended or broke (PR #293 r6): whatever waits on it (the warm-up, a request) ends now, once, and
    // the worker is stopped — no answer can come any more.
    let answersGone = false;
    const answersEnd = () => {
      if (answersGone) return;
      answersGone = true;
      this.next?.(new Error("exit"));
      this.kill();
    };
    fd3.on("end", answersEnd);
    fd3.on("error", answersEnd);
    const first = new Promise<string | Error>((resolve) => {
      const timer = setTimeout(() => resolve(new Error("timeout")), this.deps.readyMs ?? LIVE.readyMs);
      this.next = (l) => {
        clearTimeout(timer);
        this.next = undefined;
        resolve(l);
      };
    });
    child.stdin.write(
      `${JSON.stringify({
        packages: this.env.packages,
        models: { stt: this.env.models.stt },
        warm: this.warm,
        language: "ko",
      })}\n`,
    );
    const got = await first;
    let ok = false;
    if (typeof got === "string") {
      try {
        const r = Ready.safeParse(JSON.parse(got));
        ok = r.success && r.data.ready;
      } catch {
        ok = false;
      }
    }
    // A failed start is stopped; the caller waits for that stop's answer (`stop()` again: the same one).
    if (!ok) void this.stop();
    return ok;
  }

  request(wav: string, language: string | null, budgetMs: number): Promise<LiveAnswer> {
    const child = this.child;
    if (!child || !this.alive() || this.next) return Promise.resolve({ ok: false, code: "exit" });
    const id = ++this.nextId;
    return new Promise<LiveAnswer>((resolve) => {
      let done = false;
      const end = (a: LiveAnswer, kill = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (this.next === consume) this.next = undefined;
        if (kill) this.kill();
        resolve(a);
      };
      const timer = setTimeout(() => end({ ok: false, code: "timeout" }, true), budgetMs);
      const consume = (line: string | Error) => {
        if (line instanceof Error)
          return end({ ok: false, code: line.message === "protocol" ? "protocol" : "exit" });
        let a: z.infer<typeof Answer> | undefined;
        try {
          const p = Answer.safeParse(JSON.parse(line));
          a = p.success ? p.data : undefined;
        } catch {
          a = undefined;
        }
        // Not this request's answer (another id or generation, or none): the worker is not trusted any more.
        if (!a || a.id !== id || a.gen !== this.gen) return end({ ok: false, code: "protocol" }, true);
        if ("error" in a) return end({ ok: false, code: "error" });
        end({ ok: true, segments: a.segments, secs: a.secs });
      };
      this.next = consume;
      child.stdin.write(`${JSON.stringify({ id, gen: this.gen, wav, language })}\n`);
    });
  }

  exited(): Promise<void> {
    if (!this.child || this.dead) return Promise.resolve();
    this.gonePromise ??= new Promise<void>((resolve) => this.onExit.push(resolve));
    return this.gonePromise;
  }

  stop(): Promise<"exited" | "timeout"> {
    if (this.stopping) return this.stopping;
    if (!this.child || this.dead) return (this.stopping = Promise.resolve("exited"));
    const gone = this.exited();
    // A start waiting for `ready` or a request waiting for its answer ends now (PR #293 r2: a cancel never waits for the
    // warm-up's deadline), its timer with it.
    this.next?.(new Error("cancelled"));
    this.kill();
    this.stopping = new Promise<"exited" | "timeout">((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), this.deps.exitMs ?? LIVE.exitMs);
      void gone.then(() => {
        clearTimeout(timer);
        resolve("exited");
      });
    });
    return this.stopping;
  }
}

/** The app's worker: a sandboxed `live.py` (macOS only — elsewhere it never starts). */
export function sandboxedLiveWorker(deps: LiveWorkerDeps = {}): LiveWorkerFactory {
  return (o) => new ProcessLiveWorker(o.gen, o.env, o.dir, o.warm, deps);
}
