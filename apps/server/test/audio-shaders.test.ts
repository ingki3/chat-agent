import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIO_DIR } from "../src/audio/packages.js";
import {
  fillShaders,
  modelsEnvVars,
  modelsOptions,
  sandboxedAudioRunner,
  workFolders,
  type ModelsJob,
} from "../src/audio/runner.js";
import { Shaders } from "../src/audio/shaders.js";
import {
  buildProfile,
  HardLinkError,
  runIsolated,
  spawnIsolated,
  type RunIsolatedOptions,
  type RunResult,
} from "../src/isolation/sandbox.js";
import { RATE, readWavPcm } from "../src/meetings/pcm.js";
import { MeetingService, untilStopped } from "../src/meetings/service.js";
import { caseInsensitive, realDataDir } from "../src/storage/data-lock.js";
import { closers, FAKE_ENV, piece, scripted, start, tmp } from "./helpers/meeting-app.js";

/**
 * #291 — a meeting's speaker model steps each run with a folder of compiled shaders of their own. Everything here uses
 * a cache folder of the test's own; the process is a scripted one (never a model), but for the real sandbox at the end.
 */
vi.setConfig({ testTimeout: 20_000 });
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

type Run = typeof runIsolated;
const done = (o: Partial<RunResult>): RunResult => ({
  code: 0,
  signal: null,
  stdout: "",
  stderr: "",
  killed: null,
  ...o,
});
const VOICE = { speaker: 0, start: 0, end: 1 };
const good = done({
  stdout: JSON.stringify({
    diarization: { ok: true, segments: [VOICE] },
    stt: { ok: true, segments: [], language: "ko" },
  }),
});
const crashed = done({ code: 1 });
const soon = (ms = 5) => new Promise((r) => setTimeout(r, ms));
/** What a server of `dataDir` names its folders. */
const own = (dataDir: string) =>
  `agentlee-${crypto.createHash("sha256").update(realDataDir(dataDir)).digest("hex").slice(0, 12)}-`;

/** A runner over a scripted process: `answer` gets each run in order; its folder is looked at as the run starts. */
async function rig(
  answer: (o: RunIsolatedOptions, n: number) => Promise<RunResult> | RunResult = () => good,
  o: { fill?: (dir: string, signal: AbortSignal) => Promise<boolean>; ready?: boolean } = {},
) {
  const cache = tmp();
  const dataDir = tmp();
  const lines: { event: string; durationMs?: number }[] = [];
  const events = () => lines;
  const note = (fields: object, event: string) => void lines.push({ ...fields, event });
  const shaders = new Shaders({
    dataDir,
    cacheDir: () => cache,
    log: { info: note, warn: note, error: note } as never,
    fill: async (_env, dir, signal) => {
      if (o.fill) return o.fill(dir, signal);
      fs.mkdirSync(path.join(dir, "deep"));
      fs.writeFileSync(path.join(dir, "deep", "compiled"), "base");
      return true;
    },
  });
  const runs: { shaders: string | undefined; env: Record<string, string>; found: string[]; mode: number }[] =
    [];
  const run: Run = async (opts) => {
    const dir = opts.shaders;
    runs.push({
      shaders: dir,
      env: opts.env,
      found: dir ? fs.readdirSync(dir) : [],
      mode: dir ? fs.statSync(dir).mode & 0o777 : 0,
    });
    return answer(opts, runs.length);
  };
  const runner = sandboxedAudioRunner({ run, shaders });
  const job = (): ModelsJob => ({
    env: FAKE_ENV,
    workdir: tmp(),
    wav: "x.wav",
    language: "ko",
    threshold: 0.5,
  });
  const left = () => fs.readdirSync(cache).sort();
  if (o.ready ?? true) {
    shaders.take(FAKE_ENV);
    await vi.waitFor(() => expect(events().map((e) => e.event)).toContain("audio.shaders_ready"));
  }
  return { cache, dataDir, shaders, runner, runs, job, left, events };
}
/** Whether each run had a folder. */
const had = (t: { runs: { shaders: string | undefined }[] }) => t.runs.map((r) => !!r.shaders);
/** A run that answers when told to. */
function held() {
  const ends: ((r: RunResult) => void)[] = [];
  return { ends, answer: () => new Promise<RunResult>((r) => ends.push(r)) };
}

describe("#291 C2: a folder per speaker step", () => {
  it("two at once: two folders, each a private copy of the base; gone after them, the base stays", async () => {
    const h = held();
    const t = await rig(h.answer);
    const both = [t.runner.diarize(t.job()), t.runner.diarize(t.job())];
    const [a, b] = t.runs;
    expect(new Set([a!.shaders, b!.shaders, path.join(t.cache, t.left()[0]!)]).size).toBeGreaterThan(1);
    expect(a!.shaders).not.toBe(b!.shaders);
    for (const r of [a!, b!]) {
      expect(path.dirname(r.shaders!)).toBe(t.cache);
      expect(path.basename(r.shaders!).startsWith(own(t.dataDir))).toBe(true);
      expect([r.found, r.mode]).toEqual([["deep"], 0o700]);
      expect(fs.readFileSync(path.join(r.shaders!, "deep", "compiled"), "utf8")).toBe("base");
    }
    // What one step writes stays its own: in no later step's folder.
    fs.writeFileSync(path.join(a!.shaders!, "written"), "by a step");
    fs.writeFileSync(path.join(a!.shaders!, "deep", "compiled"), "by a step");
    h.ends.splice(0).forEach((f) => f(good));
    expect(await Promise.all(both)).toEqual([
      { ok: true, turns: [VOICE] },
      { ok: true, turns: [VOICE] },
    ]);
    expect(t.left()).toHaveLength(1);
    const next = t.runner.diarize(t.job());
    expect(t.runs[2]!.found).toEqual(["deep"]);
    expect(fs.readFileSync(path.join(t.runs[2]!.shaders!, "deep", "compiled"), "utf8")).toBe("base");
    h.ends[0]!(good);
    await next;
    expect(t.left()).toHaveLength(1);
  });

  it("the words' step and the decoder get none — not even while the speaker steps do", async () => {
    const t = await rig();
    await t.runner.transcribe(t.job());
    await t.runner.diarize(t.job());
    await t.runner.transcribe(t.job());
    const c = t.job();
    await t.runner.convert({ env: FAKE_ENV, workdir: c.workdir, input: "x" });
    expect(had(t)).toEqual([false, true, false, false]);
    for (const i of [0, 2]) expect(Object.keys(t.runs[i]!.env)).toEqual(Object.keys(modelsEnvVars("")));
    expect(t.runs.map((r) => "DIRHELPER_USER_DIR_SUFFIX" in r.env)).toEqual([false, true, false, false]);
  });

  it("the words' step neither starts the base nor turns anything off when it fails", async () => {
    const t = await rig(() => crashed, { ready: false });
    expect((await t.runner.transcribe(t.job())).ok).toBe(false);
    await soon();
    expect([t.left(), t.events()]).toEqual([[], []]);
  });

  it("gone after a failure and after a stop — a stopped step's only once its process has ended", async () => {
    const h = held();
    const t = await rig(h.answer);
    const ac = new AbortController();
    const step = untilStopped(t.runner.diarize(t.job(), ac.signal), ac.signal);
    ac.abort();
    expect((await step).ok).toBe(false);
    expect(t.left()).toHaveLength(2);
    h.ends[0]!(done({ code: null, killed: "aborted" }));
    await vi.waitFor(() => expect(t.left()).toHaveLength(1));
    const failed = t.runner.diarize(t.job());
    h.ends[1]!(crashed);
    expect((await failed).ok).toBe(false);
    expect(t.left()).toEqual([]); // turned off: the base too
  });
});

describe("#291 C3: what the profile adds", () => {
  const w = "/data/audio-scratch/w";
  const job = { env: FAKE_ENV, workdir: w, wav: `${w}/out/a.wav`, language: "ko", threshold: 0.85 };
  /** The program folder of this checkout under a fixed name. */
  const fixed = (o: RunIsolatedOptions) => ({
    ...o,
    trusted: o.trusted!.map((p) => (p === AUDIO_DIR ? "/srv/audio" : p)),
  });
  const TODAY = `(version 1)
(deny default)
(import "system.sb")
(allow signal (target same-sandbox))
(allow process-exec (literal "/opt/py/bin/python3.12"))
(allow file-read* (literal "/opt/py/bin/python3.12"))
(allow file-read* (subpath "/data/audio-scratch/w/out"))
(allow file-read* (subpath "/opt/py"))
(allow file-read* (subpath "/srv/audio"))
(allow file-read* (subpath "/data/audio-packages/p"))
(allow file-read* (subpath "/data/audio-models/m/stt"))
(allow file-read* (subpath "/data/audio-models/m/diarizer"))
(allow file-read* file-write* (subpath "/data/audio-scratch/w/py"))
(allow file-read-metadata (literal "/data/audio-scratch/w") (literal "/data/audio-scratch") (literal "/data") (literal "/opt") (literal "/srv") (literal "/data/audio-packages") (literal "/data/audio-models/m") (literal "/data/audio-models") (literal "/opt/py/bin") (literal "/opt/py") (literal "/"))
(allow iokit-open (iokit-user-client-class "AGXDeviceUserClient") (iokit-user-client-class "IOSurfaceRootUserClient"))
(deny file-write-flags)
`;

  it("without a folder: today's profile and environment, letter for letter — both model steps", () => {
    for (const step of ["diarize", "transcribe"] as const) {
      const o = modelsOptions(job, step);
      expect(buildProfile(fixed(o))).toBe(TODAY);
      expect(JSON.stringify(o.env)).toBe(JSON.stringify(modelsEnvVars(w)));
      expect("shaders" in o).toBe(false);
    }
  });

  it("with one: three lines, for that folder alone, and its name in the environment", () => {
    const o = modelsOptions(job, "diarize", "/cache/agentlee-1-2");
    const was = TODAY.split("\n");
    const is = buildProfile(fixed(o)).split("\n");
    expect(is.filter((l) => !was.includes(l))).toEqual([
      '(allow file-read* file-write* (subpath "/cache/agentlee-1-2"))',
      '(allow file-read-metadata (literal "/data/audio-scratch/w") (literal "/data/audio-scratch") (literal "/data") (literal "/cache") (literal "/opt") (literal "/srv") (literal "/data/audio-packages") (literal "/data/audio-models/m") (literal "/data/audio-models") (literal "/opt/py/bin") (literal "/opt/py") (literal "/"))',
      '(allow file-issue-extension (require-all (extension-class "com.apple.app-sandbox.read-write") (subpath "/cache/agentlee-1-2")))',
    ]);
    // Of today's lines only the one of the folders above is replaced; the last word (no flag changes) stays last.
    expect(was.filter((l) => !is.includes(l))).toHaveLength(1);
    expect(is.at(-2)).toBe("(deny file-write-flags)");
    expect(o.env).toEqual({ ...modelsEnvVars(w), DIRHELPER_USER_DIR_SUFFIX: "agentlee-1-2" });
  });

  it("without the GPU a folder is ignored", () => {
    const o = { ...fixed(modelsOptions(job, "diarize")), gpu: false };
    expect(buildProfile({ ...o, shaders: "/cache/agentlee-1-2" })).toBe(buildProfile(o));
  });
});

describe("#291 C4: one run, whatever happens to the folder", () => {
  it("while the base is filled: as before, once; once ready the next step gets one", async () => {
    let filled!: (ok: boolean) => void;
    const t = await rig(undefined, { ready: false, fill: () => new Promise((r) => (filled = r)) });
    for (let i = 0; i < 2; i++) expect((await t.runner.diarize(t.job())).ok).toBe(true);
    expect(had(t)).toEqual([false, false]);
    expect(t.left()).toHaveLength(1); // one base under way, not two
    filled(true);
    await vi.waitFor(() => expect(t.events().map((e) => e.event)).toEqual(["audio.shaders_ready"]));
    expect(typeof t.events()[0]!.durationMs).toBe("number");
    await t.runner.diarize(t.job());
    expect(had(t)).toEqual([false, false, true]);
  });

  it("a stop while the base is filled changes nothing: it is finished and used", async () => {
    let filled!: (ok: boolean) => void;
    let told = false;
    const t = await rig(() => done({ code: null, killed: "aborted" }), {
      ready: false,
      fill: (_dir, signal) => {
        signal.addEventListener("abort", () => (told = true));
        return new Promise((r) => (filled = r));
      },
    });
    const ac = new AbortController();
    const step = t.runner.diarize(t.job(), ac.signal);
    ac.abort();
    await step;
    filled(true);
    await vi.waitFor(() => expect(t.events().map((e) => e.event)).toEqual(["audio.shaders_ready"]));
    await t.runner.diarize(t.job(), ac.signal);
    expect([told, had(t)]).toEqual([false, [false, true]]);
  });

  it("the base could not be filled (an answer or an exception): off, its folder gone, not tried again", async () => {
    for (const fill of [async () => false, () => Promise.reject(new Error("no"))]) {
      const calls = vi.fn(fill);
      const t = await rig(undefined, { ready: false, fill: calls });
      await t.runner.diarize(t.job());
      await vi.waitFor(() => expect(t.events().map((e) => e.event)).toEqual(["audio.shaders_off"]));
      expect((await t.runner.diarize(t.job())).ok).toBe(true);
      expect([had(t), t.left(), calls.mock.calls.length]).toEqual([[false, false], [], 1]);
    }
  });

  it("no cache folder on this system: off, the steps as before", async () => {
    const shaders = new Shaders({ dataDir: "/d", cacheDir: () => undefined, fill: async () => true });
    const seen: (string | undefined)[] = [];
    const run: Run = async (o) => (seen.push(o.shaders), good);
    const runner = sandboxedAudioRunner({ run, shaders });
    shaders.sweep();
    for (let i = 0; i < 2; i++) {
      await runner.diarize({ env: FAKE_ENV, workdir: tmp(), wav: "x", language: null, threshold: 0.3 });
      await soon();
    }
    expect(seen).toEqual([undefined, undefined]);
  });

  it("a copy that fails: that step alone goes without, nothing half-made is left, the next gets one", async () => {
    const t = await rig();
    const copy = vi.spyOn(fs, "cpSync").mockImplementationOnce((_from, to) => {
      fs.writeFileSync(path.join(String(to), "half"), "");
      throw new Error("ENOSPC");
    });
    expect((await t.runner.diarize(t.job())).ok).toBe(true);
    expect(copy).toHaveBeenCalledTimes(1);
    expect(t.left()).toHaveLength(1);
    await t.runner.diarize(t.job());
    expect(had(t)).toEqual([false, true]);
    expect(t.events().map((e) => e.event)).toEqual(["audio.shaders_ready"]);
  });

  it("a step with a folder that fails by itself — the model, a limit — is not run again; off from then on", async () => {
    const failures: [string, () => RunResult | Promise<RunResult>, string][] = [
      ["exit", () => crashed, "audio_failed"],
      ["no report", () => done({ stdout: "no" }), "audio_failed"],
      [
        "the model's own error",
        () => done({ stdout: JSON.stringify({ diarization: { ok: false, error: "x" }, stt: null }) }),
        "audio_failed",
      ],
      ["time", () => done({ code: null, killed: "timeout" }), "audio_timeout"],
      ["memory", () => done({ code: null, killed: "memory" }), "audio_memory_limit"],
      ["output", () => done({ code: null, killed: "output" }), "audio_failed"],
      ["not started", () => Promise.reject(new Error("spawn")), "audio_unavailable"],
    ];
    for (const [name, fail, code] of failures) {
      const t = await rig((_o, n) => (n === 1 ? fail() : good));
      expect(await t.runner.diarize(t.job()), name).toEqual({ ok: false, code });
      expect([had(t), t.left()], name).toEqual([[true], []]);
      expect((await t.runner.diarize(t.job())).ok, name).toBe(true);
      expect(had(t), name).toEqual([true, false]);
      expect(
        t.events().map((e) => e.event),
        name,
      ).toEqual(["audio.shaders_ready", "audio.shaders_off"]);
    }
  });

  it("a stop — the recording stopped, the meeting's time limit — is no failure: the next step gets a folder", async () => {
    const h = held();
    const t = await rig(h.answer);
    // The runner's answer to a stop, and one that failed on its own while it was being stopped.
    for (const r of [done({ code: null, killed: "aborted" }), crashed]) {
      const ac = new AbortController();
      const step = t.runner.diarize(t.job(), ac.signal);
      ac.abort();
      h.ends.pop()!(r);
      expect((await step).ok).toBe(false);
    }
    void t.runner.diarize(t.job());
    expect(had(t)).toEqual([true, true, true]);
    expect(t.events().map((e) => e.event)).toEqual(["audio.shaders_ready"]);
  });

  it("two steps, one failed: the other's late answer counts, and turns nothing on again", async () => {
    const h = held();
    const t = await rig(h.answer);
    const [a, b] = [t.runner.diarize(t.job()), t.runner.diarize(t.job())];
    h.ends[0]!(crashed);
    expect((await a).ok).toBe(false);
    expect(t.left()).toHaveLength(1); // the other's, still in use
    h.ends[1]!(good);
    expect((await b).ok).toBe(true);
    const c = t.runner.diarize(t.job());
    h.ends[2]!(good);
    expect((await c).ok).toBe(true);
    expect([had(t), t.left()]).toEqual([[true, true, false], []]);
    expect(t.events().filter((e) => e.event === "audio.shaders_off")).toHaveLength(1);
  });

  it("the base: one speaker step on a synthetic tone, in the base folder; true only for an answer", async () => {
    const seen: RunIsolatedOptions[] = [];
    const fill = async (r: RunResult) => {
      const w = tmp();
      const run: Run = async (o) => (seen.push(o), r);
      return { w, ok: await fillShaders(FAKE_ENV, w, "/cache/base", new AbortController().signal, run) };
    };
    const { w, ok } = await fill(good);
    expect([ok, seen.length]).toEqual([true, 1]);
    expect(seen[0]!.shaders).toBe("/cache/base");
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    const asked = JSON.parse(seen[0]!.stdin!) as { wav: string; diarize: boolean; stt: boolean };
    expect(asked).toMatchObject({ diarize: true, stt: false });
    expect(path.dirname(asked.wav)).toBe(workFolders(w).out);
    const pcm = readWavPcm(asked.wav)!;
    expect(pcm.length / 2 / RATE).toBe(3);
    // A pure tone: the same whole second three times.
    expect(pcm.subarray(0, RATE * 2).equals(pcm.subarray(RATE * 2, RATE * 4))).toBe(true);
    expect((await fill(crashed)).ok).toBe(false);
  });
});

describe("#291 C5: the stop and what is left", () => {
  it("a step that ends late: the slot is free at once, the close ends once its folder is gone", async () => {
    const h = held();
    const t = await rig(h.answer);
    const ac = new AbortController();
    const step = untilStopped(t.runner.diarize(t.job(), ac.signal), ac.signal);
    ac.abort();
    await step;
    let closed = false;
    const close = t.shaders.close().then(() => (closed = true));
    await soon(60);
    expect([closed, t.left().length]).toEqual([false, 1]);
    h.ends[0]!(done({ code: null, killed: "aborted" }));
    await close;
    expect(t.left()).toEqual([]);
    // The server stops: no trouble to report, and nothing gets a folder any more.
    expect(t.events().map((e) => e.event)).toEqual(["audio.shaders_ready"]);
    void t.runner.diarize(t.job());
    expect(had(t)).toEqual([true, false]);
  });

  it("a step that never ends: the close waits one second; the next start removes its folder", async () => {
    const t = await rig(() => new Promise(() => undefined));
    void t.runner.diarize(t.job());
    const at = performance.now();
    await t.shaders.close();
    const waited = performance.now() - at;
    expect(waited).toBeGreaterThanOrEqual(950);
    expect(waited).toBeLessThan(3000);
    expect(t.left()).toHaveLength(1);
    new Shaders({ dataDir: t.dataDir, cacheDir: () => t.cache, fill: async () => false }).sweep();
    expect(t.left()).toEqual([]);
  });

  it("while the base is filled: the fill is told to stop, waited for, and its folder goes", async () => {
    const t = await rig(undefined, {
      ready: false,
      // It answers "done" after the stop: too late to count.
      fill: (_dir, signal) =>
        new Promise((r) => signal.addEventListener("abort", () => setTimeout(() => r(true), 40))),
    });
    await t.runner.diarize(t.job());
    expect(t.left()).toHaveLength(1);
    await t.shaders.close();
    expect([t.left(), t.events()]).toEqual([[], []]);
  });

  const sweep = (dataDir: string, cache: string) =>
    new Shaders({ dataDir, cacheDir: () => cache, fill: async () => false }).sweep();

  it("the start removes only a real folder with a whole name of its own: like names, files and links stay", () => {
    const [cache, dataDir, elsewhere] = [tmp(), tmp(), tmp()];
    const name = () => own(dataDir) + crypto.randomUUID();
    const folder = (n: string) => (fs.mkdirSync(path.join(cache, n, "deep"), { recursive: true }), n);
    const mine = folder(name());
    const stay = [`${own(dataDir)}old`, own(dataDir), `${name()}-x`, `${name()}.bak`, `x${name()}`].map(
      folder,
    );
    stay.push(folder(own(dataDir) + crypto.randomUUID().replaceAll("-", "")));
    const [file, link, dangling] = [name(), name(), name()];
    fs.writeFileSync(path.join(cache, file), "a file");
    fs.writeFileSync(path.join(elsewhere, "kept"), "someone's");
    fs.symlinkSync(elsewhere, path.join(cache, link));
    fs.symlinkSync(path.join(elsewhere, "none"), path.join(cache, dangling));
    expect(fs.readdirSync(cache)).toContain(mine);
    sweep(dataDir, cache);
    expect(fs.readdirSync(cache).sort()).toEqual([...stay, file, link, dangling].sort());
    expect(fs.readdirSync(elsewhere)).toEqual(["kept"]);
    for (const n of stay) expect(fs.readdirSync(path.join(cache, n))).toEqual(["deep"]);
  });

  it("the names it makes and the names it removes are one rule: all it made go, a name it cannot make stays", async () => {
    const [cache, dataDir] = [tmp(), tmp()];
    const s = new Shaders({ dataDir, cacheDir: () => cache, fill: async () => true });
    await vi.waitFor(() => expect(s.take(FAKE_ENV)).toBeDefined());
    for (let i = 0; i < 50; i++) s.take(FAKE_ENV);
    const made = fs.readdirSync(cache);
    expect(made).toHaveLength(52);
    sweep(dataDir, cache);
    expect(fs.readdirSync(cache)).toEqual([]);

    // One name, changed in one place to what the rule cannot give. (Another random digit is another name of its own.)
    const [name, id] = [made[0]!, made[0]!.length - 36];
    const other = new Set<string>();
    const put = (i: number, c: string, skip = 1) => other.add(name.slice(0, i) + c + name.slice(i + skip));
    for (let i = 0; i < name.length; i++) {
      put(i, "");
      put(i, "0", 0);
      put(i, "g");
      put(i, name[i]!.toUpperCase());
      // The product's name and the data folder's hash are fixed; so are the version and the variant's bits.
      const wrong = i < id ? "0123456789abcdef" : { 14: "012356789abcdef", 19: "01234567cdef" }[i - id];
      for (const c of wrong ?? "") put(i, c);
    }
    for (const u of ["019b5e0a-7c1e-7d3a-9f00-0123456789ab", "00000000-0000-0000-0000-000000000000"])
      other.add(name.slice(0, id) + u);
    other.delete(name);
    put(name.length, "0");
    put(name.length, "\n");
    expect(other.size).toBeGreaterThan(300);
    // One at a time: on a volume that ignores letter case two of them would be one folder.
    const gone = [...other].filter((n) => {
      fs.mkdirSync(path.join(cache, n));
      sweep(dataDir, cache);
      const left = fs.existsSync(path.join(cache, n));
      if (left) fs.rmdirSync(path.join(cache, n));
      return !left;
    });
    expect(gone).toEqual([]);
  });

  it("a step's folder put aside for a link: only the link goes, never what it points to", async () => {
    const elsewhere = tmp();
    fs.writeFileSync(path.join(elsewhere, "kept"), "someone's");
    const t = await rig((o) => {
      fs.rmSync(o.shaders!, { recursive: true });
      fs.symlinkSync(elsewhere, o.shaders!);
      return good;
    });
    expect((await t.runner.diarize(t.job())).ok).toBe(true);
    expect(t.left()).toHaveLength(1);
    const base = path.join(t.cache, t.left()[0]!);
    fs.rmSync(base, { recursive: true });
    fs.symlinkSync(elsewhere, base);
    await t.shaders.close();
    expect([t.left(), fs.readdirSync(elsewhere)]).toEqual([[], ["kept"]]);
  });

  /** What a server of `dataDir` killed at work leaves: its base and a step's folder. */
  const killed = async (dataDir: string, cache: string) => {
    const s = new Shaders({ dataDir, cacheDir: () => cache, fill: async () => true });
    await vi.waitFor(() => expect(s.take(FAKE_ENV)).toBeDefined());
    return fs.readdirSync(cache);
  };

  it("the data folder by its real path, as its lock: found again through links, others' never", async () => {
    const root = tmp();
    const [a, b, link] = ["a", "b", "link"].map((n) => path.join(root, n)) as [string, string, string];
    for (const d of [a, b]) fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.symlinkSync(a, link);
    fs.symlinkSync(path.join("link", "data"), path.join(root, "far"));
    const spelled = [path.join(a, "data"), path.join(link, "data"), path.join(root, "far")];
    for (const left of spelled)
      for (const next of spelled) {
        const cache = tmp();
        expect(await killed(left, cache)).toHaveLength(2);
        sweep(path.join(b, "data"), cache);
        expect(fs.readdirSync(cache)).toHaveLength(2);
        sweep(next, cache);
        expect(fs.readdirSync(cache), `${left} then ${next}`).toEqual([]);
      }
    // The same link, now to another folder: that one's server leaves the first one's alone.
    const cache = tmp();
    await killed(path.join(link, "data"), cache);
    fs.unlinkSync(link);
    fs.symlinkSync(b, link);
    sweep(path.join(link, "data"), cache);
    expect(fs.readdirSync(cache)).toHaveLength(2);
  });

  it("the data folder in another letter case: the same one where the volume says so, another one where not", async () => {
    const root = tmp();
    const [lower, upper] = [path.join(root, "data"), path.join(root, "Data")];
    fs.mkdirSync(lower);
    const same = caseInsensitive(root);
    if (!same) fs.mkdirSync(upper);
    for (const [left, next] of [
      [lower, upper],
      [upper, lower],
    ] as const) {
      const cache = tmp();
      await killed(left, cache);
      sweep(next, cache);
      expect(fs.readdirSync(cache)).toHaveLength(same ? 0 : 2);
      sweep(left, cache);
      expect(fs.readdirSync(cache)).toEqual([]);
    }
  });

  it("a folder made whose real path cannot be read does not stay: a step's, the base", async () => {
    const real = fs.realpathSync.native;
    const refuse = (cache: () => string) =>
      vi.spyOn(fs.realpathSync, "native").mockImplementation(((p: string) => {
        if (path.dirname(p) === cache()) throw Object.assign(new Error("no"), { code: "EIO" });
        return real(p);
      }) as never);
    const t = await rig();
    const spy = refuse(() => t.cache);
    expect((await t.runner.diarize(t.job())).ok).toBe(true);
    expect([had(t), t.left().length]).toEqual([[false], 1]); // the base
    spy.mockRestore();
    await t.runner.diarize(t.job());
    expect(had(t)).toEqual([false, true]);

    const u = await rig(undefined, { ready: false });
    refuse(() => u.cache);
    await u.runner.diarize(u.job());
    await vi.waitFor(() => expect(u.events().map((e) => e.event)).toEqual(["audio.shaders_off"]));
    expect(u.left()).toEqual([]);
  });

  it("a removal the system refused: the step's answer stands, the next start removes it", async () => {
    const t = await rig();
    const rm = vi.spyOn(fs, "rmSync").mockImplementation(() => {
      throw Object.assign(new Error("no"), { code: "EPERM" });
    });
    expect((await t.runner.diarize(t.job())).ok).toBe(true);
    expect(t.left()).toHaveLength(2);
    await t.shaders.close();
    rm.mockRestore();
    expect(t.left()).toHaveLength(2);
    new Shaders({ dataDir: t.dataDir, cacheDir: () => t.cache, fill: async () => false }).sweep();
    expect(t.left()).toEqual([]);
  });
});

// ---- the app: a scripted process behind the meetings' own runner ----

/** The process of each step, answered by the meeting tests' scripted models. */
function processes(
  script: Parameters<typeof scripted>[0] = {},
  answer?: (step: string) => RunResult | Promise<RunResult> | undefined,
) {
  const models = scripted(script).runner;
  const seen: { step: string; shaders: string | undefined; cache: string[] }[] = [];
  const cache = tmp();
  const run: Run = async (o) => {
    if (!o.stdin) {
      const wav = o.args.at(-1)!;
      const workdir = path.dirname(path.dirname(wav));
      await models.convert({ env: FAKE_ENV, workdir, input: o.args[o.args.indexOf("-i") + 1]! });
      seen.push({ step: "decode", shaders: o.shaders, cache: fs.readdirSync(cache) });
      return done({});
    }
    const j = JSON.parse(o.stdin) as { wav: string; diarize: boolean };
    const step = path.basename(j.wav) === "tone.wav" ? "fill" : j.diarize ? path.basename(j.wav) : "words";
    seen.push({ step, shaders: o.shaders, cache: fs.readdirSync(cache) });
    const told = await answer?.(step);
    if (told) return told;
    if (step === "fill") return good;
    const job = { env: FAKE_ENV, workdir: path.dirname(path.dirname(j.wav)), wav: j.wav } as ModelsJob;
    const d = j.diarize ? await models.diarize(job, o.signal) : undefined;
    const w = j.diarize ? undefined : await models.transcribe(job, o.signal);
    return done({
      stdout: JSON.stringify({
        diarization: d ? (d.ok ? { ok: true, segments: d.turns } : { ok: false, error: "x" }) : null,
        stt: w ? (w.ok ? { ok: true, segments: w.segments } : { ok: false, error: "x" }) : null,
      }),
    });
  };
  return { process: { run, cacheDir: () => cache }, seen, cache, left: () => fs.readdirSync(cache) };
}
const talk = piece([
  [1001, 12_000],
  [1002, 12_000],
]);

describe("#291 in the app", () => {
  it("a meeting: the speaker steps get a folder each, words and decoding never; all gone after the close", async () => {
    const p = processes();
    const t = await start({ process: p.process });
    const m = await t.create();
    for (const seq of [1, 2]) {
      await t.upload(m, seq, talk);
      await t.idle();
    }
    await t.finish(m, 2);
    await t.idle();
    const with_ = (s: string) => p.seen.filter((x) => x.step === s).map((x) => !!x.shaders);
    expect(with_("words").length).toBeGreaterThanOrEqual(2);
    expect([...with_("words"), ...with_("decode")]).not.toContain(true);
    expect(with_("fill")).toEqual([true]);
    expect(with_("window.wav").at(-1)).toBe(true);
    expect(with_("full.wav")).toEqual([true]);
    const names = p.seen.flatMap((x) => (x.shaders ? [x.shaders] : []));
    expect(new Set(names).size).toBe(names.length);
    expect((await t.segments(m.conversation.id)).every((s) => s.speaker !== null)).toBe(true);
    expect(p.left()).toHaveLength(1);
    await t.app.close();
    expect(p.left()).toEqual([]);
    const logged = t.log.filter((l) => l.includes("audio.shaders"));
    expect(logged.map((l) => (JSON.parse(l) as { msg: string }).msg)).toEqual(["audio.shaders_ready"]);
    expect(logged[0]).toContain('"durationMs":');
    expect(logged[0]).not.toContain(p.cache);
  });

  it("speaker steps that fail with it: the words stay, the meeting goes on, the next step is as before", async () => {
    let fail = false;
    const p = processes({}, (step) => (fail && step !== "words" ? crashed : undefined));
    const t = await start({ process: p.process });
    const m = await t.create();
    await t.upload(m, 1, talk);
    await t.idle();
    fail = true;
    await t.upload(m, 2, talk);
    await t.idle();
    fail = false;
    const at = p.seen.length;
    await t.upload(m, 3, talk);
    await t.idle();
    expect((await t.view(m.conversation.id)).status).toBe("recording");
    const { pieces } = await t.transcript(m.conversation.id);
    expect(pieces.map((x) => [x.seq, x.segments.length > 0])).toEqual([1, 2, 3].map((seq) => [seq, true]));
    expect(p.seen.slice(at).some((x) => x.step === "window.wav")).toBe(true);
    expect(p.seen.slice(at).filter((x) => x.shaders)).toEqual([]);
    expect(p.left()).toEqual([]);
  });

  it("the meeting's own time limit on a speaker step: the meeting goes on, the next one gets a folder", async () => {
    let hang = false;
    let end: ((r: RunResult) => void) | undefined;
    const p = processes({}, (step) =>
      hang && step === "window.wav" ? new Promise<RunResult>((r) => (end = r)) : undefined,
    );
    const t = await start({ process: p.process, limits: { stepTimeoutMs: 400 } });
    const m = await t.create();
    await t.upload(m, 1, talk);
    await t.idle();
    hang = true;
    await t.upload(m, 2, talk);
    await t.idle();
    expect(end).toBeDefined();
    end!(done({ code: null, killed: "aborted" }));
    hang = false;
    const at = p.seen.length;
    await t.upload(m, 3, talk);
    await t.idle();
    expect((await t.view(m.conversation.id)).status).toBe("recording");
    expect(
      p.seen
        .slice(at)
        .filter((x) => x.step === "window.wav")
        .map((x) => !!x.shaders),
    ).toEqual([true]);
  });

  it("the start removes what was left — no model run, before any meeting step, and only this data folder's", async () => {
    const dataDir = path.join(tmp(), "data");
    const p = processes();
    const other = own(path.join(tmp(), "data")) + crypto.randomUUID();
    const stranger = "com.example.other";
    for (const n of [own(dataDir) + crypto.randomUUID(), other, stranger])
      fs.mkdirSync(path.join(p.cache, n, "deep"), { recursive: true });
    const order = [vi.spyOn(Shaders.prototype, "sweep"), vi.spyOn(MeetingService.prototype, "start")];
    const t = await start({ process: p.process, dataDir });
    expect(order.map((s) => s.mock.calls.length)).toEqual([1, 1]);
    expect(order[0]!.mock.invocationCallOrder[0]).toBeLessThan(order[1]!.mock.invocationCallOrder[0]!);
    expect(p.seen).toEqual([]);
    expect(p.left().sort()).toEqual([other, stranger].sort());
    await t.app.close();
    expect(p.left().sort()).toEqual([other, stranger].sort());
  });

  it("the close comes after the meetings': a step stopped by it is waited for, its folder gone at the end", async () => {
    let hang = false;
    let ended = false;
    const p = processes({}, (step) =>
      hang && step === "window.wav"
        ? new Promise<RunResult>((r) =>
            setTimeout(() => ((ended = true), r(done({ code: null, killed: "aborted" }))), 700),
          )
        : undefined,
    );
    const t = await start({ process: p.process });
    const m = await t.create();
    await t.upload(m, 1, talk);
    await t.idle();
    hang = true;
    await t.upload(m, 2, talk);
    void t.idle();
    await vi.waitFor(() => expect(p.left()).toHaveLength(2));
    const meetingsClosed = vi.spyOn(MeetingService.prototype, "close");
    const closed = vi.spyOn(Shaders.prototype, "close");
    await t.app.close();
    expect([ended, p.left()]).toEqual([true, []]);
    await meetingsClosed.mock.results[0]!.value;
    expect(meetingsClosed.mock.invocationCallOrder[0]).toBeLessThan(closed.mock.invocationCallOrder[0]!);
  });
});

// ---- the real sandbox (macOS) ----

describe.skipIf(process.platform !== "darwin")("#291 in the real sandbox (macOS)", () => {
  it("a step reaches its own folder and no other: not another step's, the base, the cache folder or its list", async () => {
    const t = await rig();
    const [mine, others] = [t.shaders.take(FAKE_ENV)!, t.shaders.take(FAKE_ENV)!];
    const base = t
      .left()
      .map((n) => path.join(t.cache, n))
      .find((d) => d !== mine && d !== others)!;
    const workdir = tmp();
    const f = workFolders(workdir);
    for (const d of [f.out, f.py]) fs.mkdirSync(d);
    const job = { env: FAKE_ENV, workdir, wav: path.join(f.out, "a.wav"), language: "ko", threshold: 0.5 };
    const code = `
      const fs = require("node:fs"), path = require("node:path"), o = {};
      const t = (n, f) => { try { f(); o[n] = true; } catch (e) { o[n] = e.code; } };
      const [mine, others, base, cache, sound] = process.argv.slice(1);
      t("write mine", () => fs.writeFileSync(path.join(mine, "x"), "1"));
      t("read mine", () => fs.readFileSync(path.join(mine, "deep", "compiled")));
      for (const [n, d] of Object.entries({ others, base })) {
        t("read " + n, () => fs.readFileSync(path.join(d, "deep", "compiled")));
        t("list " + n, () => fs.readdirSync(d));
        t("write " + n, () => fs.writeFileSync(path.join(d, "x"), "1"));
      }
      t("list cache", () => fs.readdirSync(cache));
      t("write cache", () => fs.writeFileSync(path.join(cache, "x"), "1"));
      t("write sound", () => fs.writeFileSync(path.join(sound, "x"), "1"));
      console.log(JSON.stringify(o));`;
    const node = fs.realpathSync(process.execPath);
    const reach = async (dir?: string) => {
      const o = modelsOptions(job, "diarize", dir);
      const r = await runIsolated({
        ...o,
        command: node,
        args: ["-e", code, mine, others, base, t.cache, f.out],
        trusted: [path.dirname(path.dirname(node))],
        stdin: "",
      });
      expect(r.code, r.stderr).toBe(0);
      return JSON.parse(r.stdout) as Record<string, true | string>;
    };
    const today = await reach();
    expect(new Set(Object.values(today))).toEqual(new Set(["EPERM"]));
    expect(await reach(mine)).toEqual({ ...today, "write mine": true, "read mine": true });
    // Like every folder a run may write: refused while a hard-linked file is in it.
    fs.linkSync(path.join(mine, "x"), path.join(mine, "y"));
    await expect(reach(mine)).rejects.toBeInstanceOf(HardLinkError);
  });

  it("without the GPU a folder is not looked at either: both ways to run answer as without one", async () => {
    const [shaders, cwd] = [tmp(), tmp()];
    fs.writeFileSync(path.join(shaders, "x"), "1");
    fs.linkSync(path.join(shaders, "x"), path.join(shaders, "y"));
    const o = { command: "/usr/bin/true", args: [], cwd, env: {}, read: [], write: [], shaders };
    const limits = { timeoutMs: 10_000, maxOutputBytes: 1000 };
    expect((await runIsolated({ ...o, ...limits })).code).toBe(0);
    const child = spawnIsolated(o);
    expect(await new Promise((r) => child.once("exit", r))).toBe(0);
    await expect(runIsolated({ ...o, ...limits, gpu: true })).rejects.toBeInstanceOf(HardLinkError);
    expect(() => spawnIsolated({ ...o, gpu: true })).toThrow(HardLinkError);
  });
});
