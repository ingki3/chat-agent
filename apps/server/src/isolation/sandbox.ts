import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Duplex } from "node:stream";
import { canonicalPath } from "../fs-safety.js";
import { findHardLinks } from "./paths.js";

/**
 * Process isolation for runtime CLIs and skills (#42, PRD D5). On macOS every child runs under `sandbox-exec`
 * with a generated profile: deny by default, then only the listed read / write / exec paths and (optionally)
 * network. The kernel checks real paths, so a symlink inside an allowed folder cannot reach outside it.
 * The environment is exactly what the caller passes — nothing is inherited from the server.
 */
export type SandboxPolicy = {
  /** Folders/files the process may read (plus the OS's own libraries, via system.sb). */
  read: string[];
  /** Folders/files the process may write (also readable). */
  write: string[];
  /** Executables the process may start (the command itself is added automatically). */
  exec?: string[];
  /**
   * "none" (default), "all", or outbound TCP to these loopback ports only — our MCP server and, for runtime
   * CLIs, the egress proxy (isolation/egress.ts) that is their only way to the internet.
   */
  network?: "none" | "all" | { loopbackPorts: number[] };
  /**
   * Read-only program folders (e.g. a runtime's install directory) that are not scanned for hard links.
   * Never put family data here.
   */
  trusted?: string[];
  /**
   * No file flag changes (`chflags`, #47 review round 1): code the model wrote could set `uchg` on its own files,
   * and the server could then not remove the folder. Mode changes (`chmod`) stay allowed.
   */
  noFlagChanges?: boolean;
  /**
   * The Apple GPU through Metal (#173: MLX models). Opens exactly the two IOKit user clients Metal needs to create a
   * device and its shared events (`AGXDeviceUserClient`, `IOSurfaceRootUserClient`) — no other IOKit client, no
   * extra mach service, no file. Checked on macOS 27 (docs/decisions/isolation.md "음성 전사 (#173)").
   */
  gpu?: boolean;
  /**
   * With `gpu` (#291): this run's own folder for compiled shaders (`audio/shaders.ts`) — read and written by it, and
   * the one folder it may hand on to the system's shader compiler, which works for it in a process of its own.
   */
  shaders?: string;
  /**
   * Child processes (#191: yt-dlp starts its JS runtime, deno, for YouTube's challenge). Adds `process-fork`; what a
   * child may run is still only `exec` (literal paths), and every child inherits this same profile. `runIsolated`
   * then measures the memory of the whole process group and kills the group (leftovers included) once the command
   * exits. Off for everything else: no runtime, skill or tool needs to fork.
   */
  fork?: boolean;
};

export type RunIsolatedOptions = SandboxPolicy & {
  command: string;
  args: string[];
  cwd: string;
  /** The complete environment of the child. Not merged with process.env. */
  env: Record<string, string>;
  timeoutMs: number;
  /** stdout + stderr beyond this are dropped and the process is killed. */
  maxOutputBytes: number;
  /** Resident memory limit (checked every 250 ms; killed above it, and also when it cannot be measured). */
  maxRssBytes?: number;
  stdin?: string;
  /**
   * Per-send approval (#129): fd 3 of the child is a socket to this function. The child writes one JSON line per
   * request it is about to send and blocks until it reads the verdict (`1\n` send, `0\n` refuse). See `serveGate`.
   */
  gate?: (line: string) => boolean;
  /**
   * Called once when the gate itself fails while the child runs — a request line over `GATE_LINE_MAX`, or an error
   * on fd 3 — so the caller records it as a refusal (#135). An over-long line also stops the child.
   */
  gateFailed?: (why: GateFailure) => void;
  /** Stops the process (SIGKILL to its group) when aborted — the server shutting down (`killed: "aborted"`). */
  signal?: AbortSignal;
  /** Tests only: replaces the `ps` measurement used by the monitor (given the job's pid). */
  probe?: (pid: number) => Promise<{ pid: number; rss: number }[]>;
  /**
   * Progress (#238 stage 4, review R6 — ffmpeg's `-progress pipe:1`): every complete stdout line is handed here as it
   * comes, instead of being kept for the result (`stdout` is then empty). A line longer than `STDOUT_LINE_MAX` stops the
   * child (`killed: "output"`); stderr still counts against `maxOutputBytes`. Every other limit is unchanged.
   */
  onStdoutLine?: (line: string) => void;
  /** Tests: reports the peak resident memory measured (bytes) when the run ends. */
  onPeakRss?: (bytes: number) => void;
};

/** One stdout line at most this long with `onStdoutLine`. */
export const STDOUT_LINE_MAX = 64 * 1024;

export type RunResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  /**
   * Why we killed it: a limit, "monitor" when its memory could not be measured (fail closed), or — `fork` only —
   * "escaped" when the command exited but something outside its process group (a child that made its own session)
   * still held its output pipes after `FORK_DRAIN_MS`: the pipes are cut and the run counts as failed.
   */
  killed: null | "timeout" | "output" | "memory" | "monitor" | "aborted" | "escaped";
};

/**
 * With `fork`: how long the output pipes may stay open after the command exited (and its group was killed) before
 * they are cut. Only a process that left the group (`setsid`) can hold them that long.
 */
export const FORK_DRAIN_MS = 2000;

/** SBPL string literal. Paths are canonicalised first; quotes and backslashes are escaped. */
const lit = (p: string) => `"${p.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The run's shader folder, if any: only with `gpu` — for the profile and for the checks before a run alike. */
const shaderFolder = (p: SandboxPolicy): string[] => (p.gpu && p.shaders ? [p.shaders] : []);

export function buildProfile(policy: SandboxPolicy & { command: string }): string {
  const read = policy.read.map(canonicalPath);
  const shaders = shaderFolder(policy).map(canonicalPath);
  const write = [...policy.write.map(canonicalPath), ...shaders];
  const exec = [policy.command, ...(policy.exec ?? [])].map(canonicalPath);
  const lines = [
    "(version 1)",
    "(deny default)",
    // OS libraries, dyld cache, locale data etc. — what any process needs to start.
    '(import "system.sb")',
    // No process-fork: a sandboxed process cannot start children, so nothing can outlive it or escape its limits
    // (process groups and polling cannot guarantee that). Our MCP servers run in the server, reached over a
    // loopback port, so runtimes do not need to fork for them. (`fork`, #191, is the one exception — yt-dlp's deno.)
    "(allow signal (target same-sandbox))",
    ...(policy.fork ? ["(allow process-fork)"] : []),
    `(allow process-exec ${exec.map((p) => `(literal ${lit(p)})`).join(" ")})`,
    ...exec.map((p) => `(allow file-read* (literal ${lit(p)}))`),
    ...[...read, ...(policy.trusted ?? []).map(canonicalPath)].map(
      (p) => `(allow file-read* (subpath ${lit(p)}))`,
    ),
    ...write.map((p) => `(allow file-read* file-write* (subpath ${lit(p)}))`),
  ];
  // Metadata (stat) of the folders above allowed paths — not their contents or listings. Programs that resolve
  // their own path (node's realpath of its script) stat every parent and fail without it.
  const parents = new Set<string>();
  for (const p of [...read, ...write, ...(policy.trusted ?? []).map(canonicalPath), ...exec])
    for (let d = path.dirname(p); d !== path.dirname(d); d = path.dirname(d)) parents.add(d);
  parents.add("/");
  if (parents.size)
    lines.push(`(allow file-read-metadata ${[...parents].map((d) => `(literal ${lit(d)})`).join(" ")})`);
  const net = policy.network ?? "none";
  if (net === "all") lines.push("(allow network*)", "(allow mach-lookup)");
  else if (net !== "none") {
    for (const port of net.loopbackPorts) {
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad port ${port}`);
      lines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
    }
  }
  if (policy.gpu)
    lines.push(
      '(allow iokit-open (iokit-user-client-class "AGXDeviceUserClient") (iokit-user-client-class "IOSurfaceRootUserClient"))',
    );
  for (const p of shaders)
    lines.push(
      `(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read-write") (subpath ${lit(p)})))`,
    );
  // Later rules win: this takes back the flag changes `file-write*` allowed above.
  if (policy.noFlagChanges) lines.push("(deny file-write-flags)");
  return lines.join("\n") + "\n";
}

export class SandboxUnavailableError extends Error {
  constructor() {
    super("process sandbox is only available on macOS (sandbox-exec)");
  }
}

export type Proc = { pid: number; rss: number };

/**
 * Resident memory (KiB) of one process via `ps` — or, with `group`, of every process of the process group it leads
 * (#191: `fork`; the caller adds them up). Rejects when ps fails, times out or prints nothing usable.
 * `group` means a `detached` child (it leads both a session and a process group, and nothing in it calls setsid or
 * setpgid — #170): that set is selected by process group on macOS (`ps -g`) and by session on Linux, where procps
 * reads a numeric `-g` as a session id anyway (`ps -s`, said explicitly).
 */
export function snapshot(pid: number, timeoutMs = 2000, group = false): Promise<Proc[]> {
  const select = group ? (process.platform === "linux" ? "-s" : "-g") : "-p";
  return new Promise((resolve, reject) => {
    const ps = spawn("/bin/ps", ["-o", "pid=,rss=", select, String(pid)], {
      env: {},
    });
    let out = "";
    const timer = setTimeout(() => {
      ps.kill("SIGKILL");
      reject(new Error("ps timed out"));
    }, timeoutMs);
    ps.stdout.on("data", (d: Buffer) => (out += d.toString()));
    ps.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    ps.on("close", () => {
      clearTimeout(timer);
      const procs = out
        .split("\n")
        .map((l) => l.trim().split(/\s+/).map(Number))
        .filter((f) => f.length === 2 && f.every(Number.isFinite))
        .map(([p, rss]) => ({ pid: p!, rss: rss! }));
      // ps exits non-zero once the process is gone; that is not a measuring failure.
      resolve(procs);
    });
  });
}

export class HardLinkError extends Error {
  constructor(readonly files: string[]) {
    super(`refusing to run: ${files.length} hard-linked file(s) in the allowed folders`);
  }
}

/**
 * Runs a command inside the sandbox with time, output and memory limits. Fails closed off macOS, and when an
 * allowed (non-trusted) folder holds a hard-linked file — the sandbox decides by path and could not tell it
 * from another family member's file.
 */
export function runIsolated(o: RunIsolatedOptions): Promise<RunResult> {
  if (process.platform !== "darwin") return Promise.reject(new SandboxUnavailableError());
  const linked = [...o.read, ...o.write, ...shaderFolder(o)].flatMap((p) => findHardLinks(canonicalPath(p)));
  if (linked.length) return Promise.reject(new HardLinkError(linked));
  const profile = buildProfile(o);
  return new Promise((resolve, reject) => {
    const child = spawn("/usr/bin/sandbox-exec", ["-p", profile, o.command, ...o.args], {
      cwd: o.cwd,
      env: o.env, // the whole environment — no inheritance
      detached: true, // own process group
      stdio: o.gate ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    });
    if (o.gate)
      serveGate(child.stdio[3] as Duplex, o.gate, (why) => {
        // A socket error after we stopped it (or after it exited) is the teardown, not a gate failure.
        if (why === "error" && (killed || exited)) return;
        o.gateFailed?.(why);
        if (why === "overflow") kill("output");
      });
    // sandbox-exec execs the command in place, and the profile forbids fork: this pid is the whole job (with `fork`,
    // the job is its process group).
    const pid = child.pid!;
    let out = "";
    let err = "";
    let bytes = 0;
    let killed: RunResult["killed"] = null;
    let exited = false;
    let settled = false;
    let drain: NodeJS.Timeout | undefined;
    const done = () => {
      clearTimeout(timer);
      clearTimeout(drain);
      clearInterval(monitor);
      o.signal?.removeEventListener("abort", onAbort);
    };
    const settle = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      done();
      try {
        o.onPeakRss?.(peak);
      } catch {
        // tests only
      }
      resolve({
        code,
        signal,
        stdout: o.onStdoutLine ? "" : out + outDec.end(),
        stderr: err + errDec.end(),
        killed,
      });
    };
    // `fork` only: the command is gone but its pipes are not closed — cut them and answer now (the time limit, a stop
    // and the drain deadline all end the call, whatever still holds the other end).
    const cut = (why: NonNullable<RunResult["killed"]>) => {
      killed ??= why;
      for (const st of child.stdio) (st as Duplex | null)?.destroy();
      settle(child.exitCode, child.signalCode);
    };
    const kill = (why: NonNullable<RunResult["killed"]>) => {
      if (killed || settled) return;
      if (exited) {
        if (o.fork) cut(why);
        return;
      }
      killed = why;
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    // One decoder per stream: a character split across two chunks is decoded whole (review #107), not as U+FFFD.
    const outDec = new StringDecoder("utf8");
    const errDec = new StringDecoder("utf8");
    const take = (target: "out" | "err") => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > o.maxOutputBytes) return kill("output");
      if (target === "out") out += outDec.write(chunk);
      else err += errDec.write(chunk);
    };
    // With `onStdoutLine`: stdout goes out line by line and is not kept (nor counted against the output limit).
    let line = "";
    const lines = (chunk: Buffer) => {
      if (killed || settled) return;
      line += outDec.write(chunk);
      for (let nl = line.indexOf("\n"); nl >= 0; nl = line.indexOf("\n")) {
        const l = line.slice(0, nl);
        line = line.slice(nl + 1);
        try {
          o.onStdoutLine!(l);
        } catch {
          // the caller's own problem
        }
      }
      if (line.length > STDOUT_LINE_MAX) kill("output");
    };
    child.stdout.on("data", o.onStdoutLine ? lines : take("out"));
    child.stderr.on("data", take("err"));
    // The child may exit before reading its input (EPIPE): that is its failure, not the server's.
    child.stdin.on("error", () => {});
    const timer = setTimeout(() => kill("timeout"), o.timeoutMs);
    const onAbort = () => kill("aborted");
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener("abort", onAbort, { once: true });

    let sampling = false;
    let peak = 0;
    const sample = async () => {
      if (sampling || killed || exited) return;
      sampling = true;
      try {
        const procs = await (o.probe ?? ((p: number) => snapshot(p, 2000, !!o.fork)))(pid);
        const me = procs.find((p) => p.pid === pid);
        // With children (`fork`): the whole group counts — yt-dlp and the deno it started together.
        const rss = o.fork ? procs.reduce((a, p) => a + p.rss, 0) : (me?.rss ?? 0);
        if (me && rss * 1024 > peak) peak = rss * 1024;
        if (!me) {
          if (!exited) kill("monitor"); // running but not measurable → cannot enforce → stop
        } else if (rss * 1024 > o.maxRssBytes!) kill("memory");
      } catch {
        kill("monitor");
      } finally {
        sampling = false;
      }
    };
    const monitor = o.maxRssBytes ? setInterval(() => void sample(), 250) : undefined;

    child.on("exit", () => {
      exited = true;
      clearInterval(monitor);
      if (!o.fork) return done();
      // A child left behind (`fork`) dies with its command: nothing outlives the job, and its pipes close. The time
      // limit and the stop stay armed until they do; a process that left the group cannot keep the call open longer
      // than the drain deadline.
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // the group is already gone
      }
      drain = setTimeout(() => cut("escaped"), FORK_DRAIN_MS);
    });
    child.on("error", (e) => {
      settled = true;
      done();
      reject(e);
    });
    child.on("close", (code, signal) => settle(code, signal));
    child.stdin.end(o.stdin ?? "");
  });
}

/** One request line on the gate at most this long (a request beyond it is refused and the child stopped). */
export const GATE_LINE_MAX = 256 * 1024;

/** Why the gate stopped answering: a request line over `GATE_LINE_MAX`, or an error on the socket. */
export type GateFailure = "overflow" | "error";

/**
 * Answers a child's per-send requests on one socket (`RunIsolatedOptions.gate`): each `\n`-terminated line is
 * handed to `gate` in order and answered `1\n` (send) or `0\n` (refuse). The length limit comes first (#135): a
 * line over `GATE_LINE_MAX` bytes is refused without being handed to `gate` — whether or not its newline has
 * arrived — and `onFail("overflow")` is called; a socket error calls `onFail("error")`. Either is final: nothing
 * after it is read or approved. Anything the child does not wait for is its own failure.
 */
export function serveGate(
  stream: Duplex,
  gate: (line: string) => boolean,
  onFail: (why: GateFailure) => void,
): void {
  let buf = Buffer.alloc(0);
  let failed = false;
  const fail = (why: GateFailure) => {
    if (failed) return;
    failed = true;
    buf = Buffer.alloc(0);
    onFail(why);
  };
  stream.on("error", () => fail("error"));
  stream.on("data", (chunk: Buffer) => {
    if (failed) return;
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const nl = buf.indexOf(10);
      // Checked before the line is processed: an over-long line is refused even when its newline is here.
      if ((nl < 0 ? buf.length : nl) > GATE_LINE_MAX) {
        stream.write("0\n");
        return fail("overflow");
      }
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8");
      buf = buf.subarray(nl + 1);
      let ok: boolean;
      try {
        ok = gate(line);
      } catch {
        ok = false;
      }
      stream.write(ok ? "1\n" : "0\n");
    }
  });
}

export type SpawnIsolatedOptions = SandboxPolicy & {
  command: string;
  args: string[];
  cwd: string;
  /** The complete environment of the child. Not merged with process.env. */
  env: Record<string, string>;
  /** Resident memory limit (checked every 250 ms; killed above it, and also when it cannot be measured). */
  maxRssBytes?: number;
  /** stderr is read (so the child never blocks on a full pipe) and handed here, at most this many bytes. */
  onStderr?: (chunk: string) => void;
  maxStderrBytes?: number;
  /** Tests only: replaces the `ps` measurement used by the monitor. */
  probe?: () => Promise<{ pid: number; rss: number }[]>;
  /**
   * Extra pipes after stdin/stdout/stderr (fd 3, 4, …): e.g. Chrome's `--remote-debugging-pipe` reads fd 3 and
   * writes fd 4 (#51), so the renderer is driven without a listening port.
   */
  extraPipes?: number;
  /**
   * A supervisor in front of `sandbox-exec`, outside the sandbox: its argv, followed by sandbox-exec's own (e.g. the
   * render watchdog, #170, which starts the sandboxed program as its child and kills it when the server is gone).
   */
  wrap?: string[];
  /** Descriptors of this process handed to the child after the extra pipes (fd 3 + extraPipes, …) — e.g. a lock. */
  inheritFds?: number[];
};

/**
 * Long-lived variant of `runIsolated` for runtime CLIs that talk over stdin/stdout (Claude Code, codex
 * app-server): same profile, same pre-checks (macOS only, no hard links), own process group, memory monitor.
 * Returns the child; the caller owns its lifetime. `killed` says why the monitor stopped it, if it did.
 */
export function spawnIsolated(o: SpawnIsolatedOptions): ChildProcessWithoutNullStreams & {
  isolationKill?: "memory" | "monitor";
} {
  if (process.platform !== "darwin") throw new SandboxUnavailableError();
  const linked = [...o.read, ...o.write, ...shaderFolder(o)].flatMap((p) => findHardLinks(canonicalPath(p)));
  if (linked.length) throw new HardLinkError(linked);
  const profile = buildProfile(o);
  const sandboxed = ["/usr/bin/sandbox-exec", "-p", profile, o.command, ...o.args];
  const [command, ...args] = o.wrap?.length ? [...o.wrap, ...sandboxed] : sandboxed;
  const child = spawn(command!, args, {
    cwd: o.cwd,
    env: o.env,
    detached: true,
    stdio: [...Array<"pipe">(3 + (o.extraPipes ?? 0)).fill("pipe"), ...(o.inheritFds ?? [])],
  }) as ChildProcessWithoutNullStreams & { isolationKill?: "memory" | "monitor" };
  const pid = child.pid;
  let exited = false;
  const kill = (why: "memory" | "monitor") => {
    if (exited || child.isolationKill) return;
    child.isolationKill = why;
    try {
      process.kill(-pid!, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  };
  let errBytes = 0;
  const maxErr = o.maxStderrBytes ?? 64 * 1024;
  child.stderr.on("data", (c: Buffer) => {
    if (errBytes >= maxErr) return;
    const part = c.subarray(0, maxErr - errBytes);
    errBytes += part.length;
    o.onStderr?.(part.toString("utf8"));
  });
  child.stdin.on("error", () => {}); // a child that died does not take the server with it
  let sampling = false;
  const monitor =
    o.maxRssBytes && pid
      ? setInterval(() => {
          if (sampling || exited) return;
          sampling = true;
          (o.probe ?? (() => snapshot(pid)))()
            .then((procs) => {
              const me = procs.find((p) => p.pid === pid);
              if (!me) {
                if (!exited) kill("monitor");
              } else if (me.rss * 1024 > o.maxRssBytes!) kill("memory");
            })
            .catch(() => kill("monitor"))
            .finally(() => (sampling = false));
        }, 250)
      : undefined;
  monitor?.unref();
  child.on("exit", () => {
    exited = true;
    clearInterval(monitor);
  });
  // An error after it started (a signal that could not be sent) is not its end: the monitor goes on until `exit` (#294).
  child.on("error", () => {
    if (!pid) clearInterval(monitor);
  });
  return child;
}

/** Builds a child environment from an allow-list of the server's variables plus explicit values. */
export function allowEnv(
  names: readonly string[],
  extra: Record<string, string> = {},
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const n of names) {
    const v = process.env[n];
    if (v !== undefined) env[n] = v;
  }
  return { ...env, ...extra };
}
