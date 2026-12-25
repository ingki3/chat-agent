import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AudioCode, type Run, type UploadedFile } from "@agentlee/shared";
import { workFolders, type AudioRunner } from "../src/audio/runner.js";
import { AudioFallbackSwitch, AudioTranscriber } from "../src/audio/service.js";
import type { ExtractRunner } from "../src/files/extract.js";
import type { FileRow } from "../src/files/store.js";
import type { PythonReport, PythonRunner } from "../src/python/runner.js";
import { selfCheckAccount } from "../src/python/selfcheck.js";
import { PythonScratchpad, writeInputCopy } from "../src/python/service.js";
import { storagePaths } from "../src/storage/paths.js";
import { extractorPdfReader } from "../src/web/pdf.js";
import { workerScratchRoot } from "../src/workers/account.js";
import { extractAsAccount } from "../src/workers/extract.js";
import { AVAILABLE, closers, LOCAL, piece, SPEECH, start, tmp, WRITE } from "./helpers/meeting-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

/**
 * The input copy into a working folder (#382, `writeInputCopy`) and its five callers — audio_transcribe, python_run,
 * the text extraction as the worker account, a meeting's piece, python_run's self-check: the server answers while it
 * copies, the copy is checked as before, and a caller stopped meanwhile starts nothing more. Every runner is scripted.
 * The copy is held, failed or changed through `fs.read`/`fs.write` (told by its 1 MB buffer).
 */

const CHUNK = 1024 * 1024;
const ofCopy = (args: unknown[]) => Buffer.isBuffer(args[1]) && args[1].length === CHUNK;
type AnyFn = (...args: unknown[]) => void;

/** Holds the copy at its first write: `held` once it is there, on with `release()`. */
function holdCopy() {
  const real = fs.write as unknown as AnyFn;
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const held = new Promise<"held">((r) => (reached = () => r("held")));
  vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
    if (!ofCopy(args)) return real(...args);
    reached();
    void gate.then(() => real(...args));
  }) as unknown as typeof fs.write);
  /** Waits until the copy is held — not for ever when the call ends without one. */
  const waitHeld = async (call: Promise<unknown>) =>
    expect(await Promise.race([held, call.then(() => "ended without a held copy")])).toBe("held");
  return { waitHeld, release };
}

/** Every write of the copy fails as a full disk does. */
function fullDisk() {
  const real = fs.write as unknown as AnyFn;
  return vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
    if (!ofCopy(args)) return real(...args);
    const e = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    setImmediate(() => (args.at(-1) as (e: Error) => void)(e));
  }) as unknown as typeof fs.write);
}

/** The copy reads other bytes than are stored (same size). */
function changedBytes() {
  const real = fs.read as unknown as AnyFn;
  return vi.spyOn(fs, "read").mockImplementation(((...args: unknown[]) => {
    if (!ofCopy(args)) return real(...args);
    const cb = args.at(-1) as (e: Error | null, n: number) => void;
    real(...args.slice(0, -1), (e: Error | null, n: number) => {
      if (n > 0) (args[1] as Buffer)[0]! ^= 0xff;
      cb(e, n);
    });
  }) as unknown as typeof fs.read);
}

const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
/** The job folders in a scratch root (none when it was never made). */
const jobsIn = (root: string) =>
  fs.existsSync(root) ? fs.readdirSync(root).filter((n) => !n.startsWith(".")) : [];

type T = Awaited<ReturnType<typeof start>>;
/** The app; its own extractor reads nothing, unless the test gives one. */
const app = (runner: ExtractRunner = async () => ({ ok: false, code: "extract_unsupported" }), o = {}) =>
  start({ ...o, app: { extract: { runner } } });

async function upload(t: T, conversationId: string, name: string, body: Buffer): Promise<UploadedFile> {
  const r = await t.app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/files`,
    headers: {
      ...WRITE,
      cookie: t.f.cookies.owner,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    payload: body,
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<UploadedFile>();
}

/** Files sent with a message of a new conversation, and the scope of its run — open again, as if still going. */
async function sent(t: T, files: Record<string, Buffer>) {
  const c = t.app.conversations!.create(t.f.users.owner.id);
  const ids: string[] = [];
  for (const [name, body] of Object.entries(files)) ids.push((await upload(t, c.id, name, body)).id);
  const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/messages`, {
    text: "파일 보냄",
    fileIds: ids,
  });
  expect(r.statusCode, r.body).toBe(201);
  const runId = (r.json() as { run: Run }).run.id;
  await vi.waitFor(() => expect(t.app.runs!.get(runId)!.endedAt).not.toBeNull(), 20_000);
  t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(runId);
  return { ids, scope: { userId: t.f.users.owner.id, conversationId: c.id, runId } };
}

// ---- the five callers, their next step scripted ----

const M4A = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypM4A ", "latin1"),
  Buffer.alloc(512),
]);

function audioOf(t: T) {
  const calls = { convert: 0, over: false, allowed: true };
  const runner: AudioRunner = {
    async convert(job) {
      calls.convert++;
      const wav = path.join(workFolders(job.workdir).out, "audio.wav");
      fs.mkdirSync(path.dirname(wav), { recursive: true });
      fs.writeFileSync(wav, "x");
      return { ok: true, wav, seconds: 3 };
    },
    diarize: async () => ({ ok: true, turns: [{ speaker: 0, start: 0, end: 3 }] }),
    transcribe: async () => ({ ok: true, segments: [{ start: 0, end: 3, text: "안녕하세요." }] }),
    chunks: async () => ({ ok: false, code: "audio_failed" }),
  };
  const svc = new AudioTranscriber({
    db: t.db,
    dataDir: t.dataDir,
    files: () => t.app.files,
    runner,
    state: AVAILABLE,
    fallback: { switch: new AudioFallbackSwitch({ get: () => undefined, set: () => {} } as never) },
    // The watch never ticks: what a stop finds is the look right after the copy.
    watchMs: 3_600_000,
    measure: () => ({ bytes: 0, entries: calls.over ? Number.MAX_SAFE_INTEGER : 1, blocked: false }),
  });
  return { svc, calls, jobs: () => jobsIn(storagePaths(t.dataDir).audioScratch) };
}

const REPORT: PythonReport = {
  status: "ok",
  exitCode: 0,
  errorType: null,
  traceback: null,
  stdout: "",
  stdoutChars: 0,
  stderr: "",
  stderrChars: 0,
};
function pythonOf(t: T) {
  /** The inputs each run found in its folder. */
  const runs: Buffer[][] = [];
  const runner: PythonRunner = async (job) => {
    runs.push(Object.values(job.files).map((f) => fs.readFileSync(path.join(job.workdir, f))));
    return { ok: true, report: REPORT };
  };
  const svc = new PythonScratchpad({
    db: t.db,
    dataDir: t.dataDir,
    files: () => t.app.files,
    runner,
    state: () => ({
      state: "available",
      env: { runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" } },
    }),
  });
  return { svc, runs, jobs: () => jobsIn(storagePaths(t.dataDir).scratch) };
}

/** The extractor as the worker account; a stand-in process answers for the launcher. */
function accountExtractor(dataDir: () => string) {
  const calls = { spawned: 0 };
  const runner: ExtractRunner = (job) =>
    extractAsAccount(
      {
        account: { user: "_agentleewk", launcher: "/usr/local/libexec/agentlee-worker-run" },
        uid: 777,
      },
      dataDir(),
      job,
      () => ({ available: false, reason: "off" }),
      {
        spawn: () => {
          calls.spawned++;
          const answer = {
            ok: true,
            sha256: job.file.sha256,
            units: 0,
            truncated: false,
            ocr: "none",
            segments: [],
          };
          const script = `process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(JSON.stringify(answer))}))`;
          return spawn(process.execPath, ["-e", script], { env: {}, stdio: ["pipe", "pipe", "pipe"] });
        },
        clean: () => {},
      },
    );
  return { runner, calls, jobs: () => jobsIn(workerScratchRoot(dataDir())) };
}

/** A stored text file and its extraction job. */
function extraction() {
  const dataDir = tmp();
  const data = Buffer.from("안녕\n");
  const file = path.join(tmp(), "stored");
  fs.writeFileSync(file, data);
  const x = accountExtractor(() => dataDir);
  const run = (signal = new AbortController().signal) =>
    x.runner({
      file: { kind: "txt", bytes: data.length, sha256: sha(data) } as FileRow,
      path: file,
      signal,
    });
  return { ...x, run };
}

function selfCheck(signal?: AbortSignal) {
  const dataDir = tmp();
  const tmpRoot = tmp();
  const serverUid = process.getuid?.() ?? 501;
  let ran = 0;
  const result = selfCheckAccount({
    account: { user: "_agentleepy", launcher: "/usr/local/libexec/agentlee-python-run" },
    env: { runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" } },
    dataDir,
    serverUid,
    probe: async () => ({ uid: serverUid + 7, readBlocked: true }),
    ownerOf: () => serverUid + 7,
    clean: () => {},
    tmpDir: () => tmpRoot,
    runner: async (job) => {
      ran++;
      fs.writeFileSync(path.join(job.workdir, "selfcheck-out.csv"), "total,10\n");
      return { ok: true, report: { ...REPORT, stdout: "selfcheck ok 10 5050\n", stdoutChars: 21 } };
    },
    ...(signal ? { signal } : {}),
  });
  const left = () => [...jobsIn(storagePaths(dataDir).scratch), ...fs.readdirSync(tmpRoot)];
  return { result, ran: () => ran, left };
}

const meetingJobs = (t: T) => jobsIn(storagePaths(t.dataDir).meetingScratch);

// ---- the copy itself ----

describe("writeInputCopy (#382)", () => {
  const copy = async (data: Buffer, want = data) => {
    const dir = tmp();
    const from = path.join(dir, "from");
    const to = path.join(dir, "to");
    fs.writeFileSync(from, data);
    const fd = fs.openSync(from, "r");
    try {
      return { ok: await writeInputCopy(fd, to, want.length, sha(want)), to };
    } finally {
      fs.closeSync(fd);
    }
  };

  it("other work goes on while 20 MB are copied", async () => {
    let turns = 0;
    let copying = true;
    const count = () => {
      if (!copying) return;
      turns++;
      setImmediate(count);
    };
    const data = crypto.randomBytes(20 * CHUNK);
    setImmediate(count);
    const r = await copy(data);
    copying = false;
    expect(r.ok).toBe(true);
    // Each of the 20 reads and 20 writes gives a turn back.
    expect(turns).toBeGreaterThanOrEqual(20);
  });

  it("the same bytes in a new server-owned 0600 file: empty, under, exactly and over 1 MB", async () => {
    for (const size of [0, 1000, CHUNK, CHUNK + 1, 2 * CHUNK + 777]) {
      const data = crypto.randomBytes(size);
      const { ok, to } = await copy(data);
      expect(ok, String(size)).toBe(true);
      expect(fs.readFileSync(to).equals(data), String(size)).toBe(true);
      const st = fs.lstatSync(to);
      expect([st.isFile(), st.mode & 0o777, st.uid]).toEqual([true, 0o600, process.getuid!()]);
    }
  });

  it("a write that takes fewer bytes than asked: the rest is written too", async () => {
    const real = fs.write as unknown as AnyFn;
    const spy = vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
      if (ofCopy(args)) args[3] = Math.min(args[3] as number, 300_000);
      return real(...args);
    }) as unknown as typeof fs.write);
    const data = crypto.randomBytes(CHUNK + 5);
    const { ok, to } = await copy(data);
    expect(ok).toBe(true);
    expect(fs.readFileSync(to).equals(data)).toBe(true);
    expect(spy).toHaveBeenCalledTimes(5);
  });

  it("a write that takes no bytes: an error, not asked again", async () => {
    const real = fs.write as unknown as AnyFn;
    let asked = 0;
    vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
      if (!ofCopy(args)) return real(...args);
      const done = args.at(-1) as (e: Error | null, put: number) => void;
      const again = ++asked > 1 ? new Error("asked again") : null;
      setImmediate(() => done(again, 0));
    }) as unknown as typeof fs.write);
    await expect(copy(crypto.randomBytes(10))).rejects.toThrow(/no progress/);
    expect(asked).toBe(1);
  });

  it("other bytes or another size are refused; a file already there is an error and stays as it is", async () => {
    const data = Buffer.from("hello");
    expect((await copy(data, Buffer.from("hellO"))).ok).toBe(false);
    expect((await copy(data, Buffer.from("hello!"))).ok).toBe(false);
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "from"), data);
    fs.writeFileSync(path.join(dir, "to"), "mine");
    const fd = fs.openSync(path.join(dir, "from"), "r");
    await expect(writeInputCopy(fd, path.join(dir, "to"), data.length, sha(data))).rejects.toThrow(/EEXIST/);
    fs.closeSync(fd);
    expect(fs.readFileSync(path.join(dir, "to"), "utf8")).toBe("mine");
  });
});

// ---- its callers ----

describe("audio_transcribe while its input is copied (#382)", () => {
  it("another request is answered before the copy ends; the call then goes on", async () => {
    const t = await app();
    const { ids, scope } = await sent(t, { "회의.m4a": M4A });
    const a = audioOf(t);
    const hold = holdCopy();
    const call = a.svc.run(scope, { fileId: ids[0] });
    await hold.waitHeld(call);
    const health = await t.app.inject({ url: "/api/health", headers: LOCAL });
    expect(health.statusCode).toBe(200);
    expect(a.calls.convert).toBe(0);
    hold.release();
    expect((await call).ok).toBe(true);
    expect(a.calls.convert).toBe(1);
  });

  it("a stored file whose bytes changed (same size): audio_file_not_found, ffmpeg never started", async () => {
    const t = await app();
    const { ids, scope } = await sent(t, { "회의.m4a": M4A });
    const other = Buffer.from(M4A);
    other[100] = 1;
    fs.writeFileSync(t.app.files!.pathOf(t.app.files!.get(ids[0]!)!), other);
    const a = audioOf(t);
    expect(await a.svc.run(scope, { fileId: ids[0] })).toEqual({ ok: false, code: "audio_file_not_found" });
    expect([a.calls.convert, a.jobs()]).toEqual([0, []]);
  });

  type Case = {
    why: string;
    code: AudioCode;
    act: (a: ReturnType<typeof audioOf>, c: AbortController) => void;
  };
  it.each<Case>([
    { why: "the answer is stopped", code: "audio_cancelled", act: (_a, c) => c.abort() },
    { why: "the permission is taken back", code: "audio_cancelled", act: (a) => (a.calls.allowed = false) },
    { why: "the folder is over its limit", code: "audio_disk_limit", act: (a) => (a.calls.over = true) },
    {
      why: "the server stops (once the service has the signal)",
      code: "audio_unavailable",
      act: (a) => a.svc.close(),
    },
  ])("$why: $code, ffmpeg never started; folder and slot go after the copy", async ({ code, act }) => {
    const t = await app();
    const { ids, scope } = await sent(t, { "회의.m4a": M4A });
    const files = t.app.files!.list(scope.conversationId).length;
    const a = audioOf(t);
    const stop = new AbortController();
    const run = (o: Parameters<AudioTranscriber["run"]>[2] = {}) => a.svc.run(scope, { fileId: ids[0] }, o);
    const hold = holdCopy();
    let ended = false;
    const call = run({ signal: stop.signal, alive: () => a.calls.allowed }).finally(() => (ended = true));
    await hold.waitHeld(call);
    act(a, stop);
    await pause();
    // Stopped, but the copy is not done: its folder and its slot stay.
    expect([ended, a.jobs().length]).toEqual([false, 1]);
    expect(await run()).toEqual({ ok: false, code: "audio_busy" });
    hold.release();
    expect(await call).toEqual({ ok: false, code });
    expect([a.calls.convert, a.jobs()]).toEqual([0, []]);
    expect(t.app.files!.list(scope.conversationId)).toHaveLength(files);
    // The slot is free: the next call runs — after the shutdown's signal, none does.
    a.calls.over = false;
    const next = await run();
    if (code === "audio_unavailable") expect(next).toEqual({ ok: false, code });
    else expect(next.ok).toBe(true);
    expect(a.calls.convert).toBe(code === "audio_unavailable" ? 0 : 1);
  });

  it("a full disk: the call fails as before, the folder and the slot go", async () => {
    const t = await app();
    const { ids, scope } = await sent(t, { "회의.m4a": M4A });
    const a = audioOf(t);
    const disk = fullDisk();
    await expect(a.svc.run(scope, { fileId: ids[0] })).rejects.toThrow(/ENOSPC/);
    expect([a.calls.convert, a.jobs()]).toEqual([0, []]);
    disk.mockRestore();
    expect((await a.svc.run(scope, { fileId: ids[0] })).ok).toBe(true);
  });
});

describe("python_run while its inputs are copied (#382)", () => {
  const FILES = { "a.csv": Buffer.from("a\n1\n"), "b.csv": Buffer.from("b\n2\n") };
  const gone = (t: T, id: string) => fs.rmSync(t.app.files!.pathOf(t.app.files!.get(id)!));

  it("a file deleted while it is copied is read to its end; one not opened yet is python_file_not_found", async () => {
    const t = await app();
    const { ids, scope } = await sent(t, FILES);
    const p = pythonOf(t);
    const hold = holdCopy();
    const one = p.svc.run(scope, { code: "1", files: [ids[0]] });
    await hold.waitHeld(one);
    gone(t, ids[0]!);
    hold.release();
    expect((await one).ok).toBe(true);
    expect(p.runs).toEqual([[FILES["a.csv"]]]);
    vi.restoreAllMocks();

    const again = await sent(t, FILES);
    const hold2 = holdCopy();
    const two = p.svc.run(again.scope, { code: "1", files: again.ids });
    await hold2.waitHeld(two);
    gone(t, again.ids[1]!);
    hold2.release();
    expect(await two).toEqual({ ok: false, code: "python_file_not_found" });
    expect([p.runs.length, p.jobs()]).toEqual([1, []]);
  });

  it("the server stops (once the service has the signal): python_failed, the interpreter never started", async () => {
    const t = await app();
    const { ids, scope } = await sent(t, FILES);
    const p = pythonOf(t);
    const hold = holdCopy();
    const call = p.svc.run(scope, { code: "1", files: ids });
    await hold.waitHeld(call);
    p.svc.close();
    await pause();
    expect(p.jobs()).toHaveLength(1);
    hold.release();
    expect(await call).toEqual({ ok: false, code: "python_failed" });
    expect([p.runs.length, p.jobs()]).toEqual([0, []]);
  });

  it("a full disk: the call fails as before, the folder and the slot go", async () => {
    const t = await app();
    const { ids, scope } = await sent(t, FILES);
    const p = pythonOf(t);
    const disk = fullDisk();
    await expect(p.svc.run(scope, { code: "1", files: ids })).rejects.toThrow(/ENOSPC/);
    expect([p.runs.length, p.jobs()]).toEqual([0, []]);
    disk.mockRestore();
    expect((await p.svc.run(scope, { code: "1", files: ids })).ok).toBe(true);
  });
});

describe("the text extraction as the worker account while its input is copied (#382)", () => {
  it("the server stops (once the service has the signal): no worker, the file stays pending and is read at the next start", async () => {
    let dataDir = "";
    const x = accountExtractor(() => dataDir);
    const t = await app(x.runner);
    dataDir = t.dataDir;
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const hold = holdCopy();
    const file = await upload(t, c.id, "a.txt", Buffer.from("안녕\n"));
    const extracts = t.app.fileExtracts!;
    const done = extracts.idle();
    await hold.waitHeld(done);
    extracts.close();
    await pause();
    expect(x.jobs()).toHaveLength(1);
    hold.release();
    await done;
    expect([x.calls.spawned, x.jobs()]).toEqual([0, []]);
    expect(extracts.get(file.id)!.status).toBe("pending");
    await t.app.close();
    const later = await app(x.runner, { db: t.db, dataDir: t.dataDir, family: t.f });
    await later.app.fileExtracts!.idle();
    expect(later.app.fileExtracts!.get(file.id)!.status).toBe("ok");
    expect(x.calls.spawned).toBe(1);
  });

  it("a web PDF whose reading is stopped: web_not_allowed, no worker; the next one is read", async () => {
    const dataDir = tmp();
    const x = accountExtractor(() => dataDir);
    const pdfDir = path.join(tmp(), "pdf");
    const read = extractorPdfReader(x.runner, pdfDir);
    const hold = holdCopy();
    const stop = new AbortController();
    const call = read(Buffer.from("%PDF-1.7 a"), stop.signal);
    await hold.waitHeld(call);
    stop.abort();
    await pause();
    expect(x.jobs()).toHaveLength(1);
    hold.release();
    expect(await call).toEqual({ ok: false, code: "web_not_allowed" });
    expect([x.calls.spawned, x.jobs(), fs.readdirSync(pdfDir)]).toEqual([0, [], []]);
    await read(Buffer.from("%PDF-1.7 b"));
    expect(x.calls.spawned).toBe(1);
  });

  it("stopped: extract_limit; other bytes: extract_changed; a full disk: extract_unavailable — no worker", async () => {
    const x = extraction();
    const hold = holdCopy();
    const stop = new AbortController();
    const call = x.run(stop.signal);
    await hold.waitHeld(call);
    stop.abort();
    hold.release();
    expect(await call).toEqual({ ok: false, code: "extract_limit" });
    vi.restoreAllMocks();
    const other = changedBytes();
    expect(await x.run()).toEqual({ ok: false, code: "extract_changed" });
    other.mockRestore();
    const disk = fullDisk();
    expect(await x.run()).toEqual({ ok: false, code: "extract_unavailable" });
    disk.mockRestore();
    expect([x.calls.spawned, x.jobs()]).toEqual([0, []]);
    expect((await x.run()).ok).toBe(true);
  });
});

describe("a meeting's piece while it is copied (#382)", () => {
  /** A meeting whose first piece is being copied. */
  const copying = async (cookie: (t: T) => string = (t) => t.f.cookies.owner) => {
    const t = await start();
    const m = await t.create(cookie(t));
    const hold = holdCopy();
    const r = await t.put(m.conversation.id, 1, piece(SPEECH(100)), {
      session: m.recorderSession,
      cookie: cookie(t),
    });
    expect(r.statusCode, r.body).toBe(201);
    const idle = t.idle();
    await hold.waitHeld(idle);
    expect(meetingJobs(t)).toHaveLength(1);
    const end = async () => {
      await pause();
      expect(meetingJobs(t)).toHaveLength(1);
      hold.release();
      await idle;
      expect([t.calls.convert, meetingJobs(t)]).toEqual([0, []]);
    };
    return { t, id: m.conversation.id, end };
  };
  const ended = (t: T, id: string) => {
    const v = t.app.meetings!.view(id)!;
    return [v.status, v.errorCode];
  };

  it("the switch turned off, or the permission taken back: nothing decoded, the meeting ends for that reason", async () => {
    const off = await copying();
    off.t.app.meetings!.setEnabled(false);
    await off.end();
    expect(ended(off.t, off.id)).toEqual(["stopped", "meeting_switched_off"]);
    vi.restoreAllMocks();

    const no = await copying((t) => t.f.cookies.stranger);
    const { t } = no;
    const set = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.stranger.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(set.statusCode).toBe(200);
    await no.end();
    expect(ended(t, no.id)).toEqual(["stopped", "meeting_not_allowed"]);
  });

  it("the meeting deleted, or the server stopping (once the service has the signal): nothing decoded", async () => {
    const del = await copying();
    const gone = del.t.api(del.t.f.cookies.owner, "DELETE", `/api/conversations/${del.id}`);
    await del.end();
    expect((await gone).statusCode).toBeLessThan(300);
    expect(del.t.app.meetings!.view(del.id)).toBeUndefined();
    vi.restoreAllMocks();

    const stop = await copying();
    const closed = stop.t.app.meetings!.close();
    await stop.end();
    await closed;
  });

  it("other bytes: meeting_decode_failed; a full disk: meeting_stt_failed — nothing decoded, the folder goes", async () => {
    for (const [fail, code] of [
      [changedBytes, "meeting_decode_failed"],
      [fullDisk, "meeting_stt_failed"],
    ] as const) {
      const t = await start();
      const m = await t.create();
      const spy = fail();
      await t.upload(m, 1, piece(SPEECH(100)));
      await t.idle();
      spy.mockRestore();
      expect([t.calls.convert, meetingJobs(t)]).toEqual([0, []]);
      expect(ended(t, m.conversation.id)).toEqual(["stopped", code]);
    }
  });
});

describe("python_run's self-check while its input is copied (#382)", () => {
  it("other bytes or a full disk fail the input step; a stop starts no job; nothing is left", async () => {
    const good = selfCheck();
    expect((await good.result).ok).toBe(true);
    expect(good.ran()).toBe(1);
    for (const fail of [changedBytes, fullDisk]) {
      const spy = fail();
      const s = selfCheck();
      expect(await s.result).toMatchObject({ ok: false, step: "input" });
      expect([s.ran(), s.left()]).toEqual([0, []]);
      spy.mockRestore();
    }
    const hold = holdCopy();
    const stop = new AbortController();
    const s = selfCheck(stop.signal);
    await hold.waitHeld(s.result);
    stop.abort();
    await pause();
    expect(s.left()).toHaveLength(2);
    hold.release();
    expect(await s.result).toMatchObject({ ok: false, step: "run" });
    expect([s.ran(), s.left()]).toEqual([0, []]);
  });
});
