import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { expect } from "vitest";
import {
  CSRF_HEADER,
  MEETING_SESSION_HEADER,
  MEETING_SHA_HEADER,
  type CreateMeetingResponse,
  type MeetingTranscript,
  type MeetingView,
} from "@agentlee/shared";
import { meetingNote } from "../../src/meetings/live.js";
import { buildApp } from "../../src/app.js";
import type { AudioEnv, AudioState } from "../../src/audio/packages.js";
import { workFolders, type AudioRunner, type Segment } from "../../src/audio/runner.js";
import { loadConfig } from "../../src/config.js";
import { createTestDb, type Db } from "../../src/db/client.js";
import { readWavPcm, wavOf, RATE } from "../../src/meetings/pcm.js";
import type { MeetingLimits } from "../../src/meetings/service.js";
import type { TranslationLimits } from "../../src/meetings/translate.js";
import type { LiveWorkerFactory } from "../../src/meetings/live-worker.js";
import type { Speech } from "../../src/meetings/provisional.js";
import { RuntimeRegistry } from "../../src/runtime/adapter.js";
import { FakeRuntime } from "../../src/runtime/fake.js";
import { createFamily, PW, type Family } from "./permission-matrix.js";

/**
 * 회의록 모드 (#273) test app: a scripted runner — never ffmpeg, Whisper, Nemotron or any outside API. A test piece is
 * a WebM header followed by raw PCM whose samples are runs of constant values (0 is silence): the scripted "ffmpeg"
 * hands those samples back as the WAV, the scripted "Whisper" answers one segment per run of one value (its text from
 * the test), the scripted "Nemotron" one speaker per value. Each test file runs `closers` after each test.
 */

export const closers: (() => Promise<unknown> | unknown)[] = [];

export const LOCAL = { host: "localhost:3000" };
export const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

export function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-meeting-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function logCapture() {
  const raw: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      raw.push(String(chunk));
      cb();
    },
  });
  return { raw, stream };
}

export const FAKE_ENV: AudioEnv = {
  runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" },
  packages: "/data/audio-packages/p",
  models: { stt: "/data/audio-models/m/stt", diarizer: "/data/audio-models/m/diarizer" },
  ffmpeg: { exe: "/opt/homebrew/Cellar/ffmpeg/8/bin/ffmpeg", trusted: ["/opt/homebrew/Cellar"] },
};
export const AVAILABLE = (): AudioState => ({ state: "available", env: FAKE_ENV });

/** WebM's EBML header with the `webm` doc type, padded to 64 bytes (what the upload checks). */
export const WEBM_HEAD = (() => {
  const b = Buffer.alloc(64);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]).copy(b);
  b.write("webm", 12, "latin1");
  return b;
})();

/** PCM of runs `[value, ms]` (value 0: silence). */
export function pcmOf(runs: [number, number][]): Buffer {
  const parts = runs.map(([v, ms]) => {
    const n = Math.round((ms * RATE) / 1000);
    const b = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) b.writeInt16LE(v, i * 2);
    return b;
  });
  return Buffer.concat(parts);
}
export const piece = (runs: [number, number][]) => Buffer.concat([WEBM_HEAD, pcmOf(runs)]);

/** Runs of one value in PCM, 10 ms frames: `{value, start, end}` in seconds. */
export function runsOf(pcm: Buffer): { v: number; start: number; end: number }[] {
  const frame = RATE / 100;
  const out: { v: number; start: number; end: number }[] = [];
  const n = Math.floor(pcm.length / 2 / frame);
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * frame * 2);
    const last = out.at(-1);
    if (last && last.v === v && Math.abs(last.end - i / 100) < 1e-9) last.end = (i + 1) / 100;
    else out.push({ v, start: i / 100, end: (i + 1) / 100 });
  }
  return out.filter((r) => r.v !== 0);
}

export type Script = {
  /** Text per sample value (default `말<value>`). */
  texts?: Record<number, string>;
  /** Speaker per sample value (default value % 10). */
  speakers?: Record<number, number>;
  /** Pieces (by call order of convert) whose decode fails, or the n-th transcribe call that fails. */
  convertFails?: Set<number>;
  transcribeFails?: Set<number>;
  diarizeFails?: boolean;
  /** Whisper also answers a segment past the unit's end (and one running over it). */
  overrun?: boolean;
  /** Until resolved, every transcribe waits (and answers as killed when its signal is aborted). */
  block?: Promise<void>;
  /**
   * Stage ④'s final pass (the whole meeting's WAV, `full.wav`): fails, or waits until resolved (answering as killed
   * when aborted — or, `late`, only after it is resolved: a runner that ends late).
   */
  finalFails?: boolean;
  finalBlock?: Promise<void>;
  /** The live speaker windows' Nemotron waits until resolved (answering as killed when aborted). */
  windowBlock?: Promise<void>;
  late?: boolean;
};
export type Calls = {
  convert: number;
  transcribe: { seconds: number; values: number[] }[];
  diarize: { seconds: number }[];
  aborted: number;
  /** Stage ④: the PCM of every whole-meeting WAV the final pass gave Nemotron (with its header's data size). */
  full: { pcm: Buffer; declared: number; workdir: string }[];
};

export function scripted(s: Script = {}) {
  const calls: Calls = { convert: 0, transcribe: [], diarize: [], aborted: 0, full: [] };
  const runner: AudioRunner = {
    async convert(job) {
      const n = ++calls.convert;
      if (s.convertFails?.has(n)) return { ok: false, code: "audio_decode_failed" };
      const data = fs.readFileSync(job.input).subarray(64);
      const out = path.join(workFolders(job.workdir).out, "audio.wav");
      fs.writeFileSync(out, wavOf(data));
      return { ok: true, wav: out, seconds: data.length / 32000 };
    },
    async transcribe(job, signal) {
      const pcm = readWavPcm(job.wav)!;
      const seconds = pcm.length / 32000;
      const runs = runsOf(pcm);
      calls.transcribe.push({ seconds, values: runs.map((r) => r.v) });
      if (s.block)
        await Promise.race([
          s.block,
          new Promise<void>((r) => {
            if (signal?.aborted) return r();
            signal?.addEventListener("abort", () => r(), { once: true });
          }),
        ]);
      if (signal?.aborted) {
        calls.aborted++;
        return { ok: false, code: "audio_failed" };
      }
      if (s.transcribeFails?.has(calls.transcribe.length)) return { ok: false, code: "audio_failed" };
      const segments: Segment[] = runs.map((r) => ({
        start: r.start,
        end: r.end,
        text: s.texts?.[r.v] ?? `말${r.v}`,
      }));
      if (s.overrun && segments.length) {
        segments[segments.length - 1]!.end = seconds + 4;
        segments.push({ start: seconds + 1, end: seconds + 3, text: "없는 말" });
      }
      return { ok: true, segments };
    },
    async diarize(job, signal) {
      const pcm = readWavPcm(job.wav)!;
      calls.diarize.push({ seconds: pcm.length / 32000 });
      if (path.basename(job.wav) === "full.wav") {
        calls.full.push({ pcm, declared: fs.readFileSync(job.wav).readUInt32LE(40), workdir: job.workdir });
        if (s.finalBlock)
          await Promise.race([
            s.finalBlock,
            ...(s.late
              ? []
              : [
                  new Promise<void>((r) => {
                    if (signal?.aborted) return r();
                    signal?.addEventListener("abort", () => r(), { once: true });
                  }),
                ]),
          ]);
        if (signal?.aborted) {
          calls.aborted++;
          return { ok: false, code: "audio_failed" };
        }
        if (s.finalFails) return { ok: false, code: "audio_failed" };
      } else if (s.windowBlock) {
        await Promise.race([
          s.windowBlock,
          new Promise<void>((r) => {
            if (signal?.aborted) return r();
            signal?.addEventListener("abort", () => r(), { once: true });
          }),
        ]);
        if (signal?.aborted) {
          calls.aborted++;
          return { ok: false, code: "audio_failed" };
        }
      }
      if (s.diarizeFails) return { ok: false, code: "audio_failed" };
      return {
        ok: true,
        turns: runsOf(pcm).map((r) => ({
          speaker: s.speakers?.[r.v] ?? r.v % 10,
          start: r.start,
          end: r.end,
        })),
      };
    },
    async chunks() {
      throw new Error("a meeting never makes fallback pieces");
    },
  };
  return { runner, calls };
}

export type Opts = {
  script?: Script;
  runner?: AudioRunner;
  /** #291: no scripted runner but the app's own, over this scripted process. */
  process?: NonNullable<NonNullable<Parameters<typeof buildApp>[1]>["meetings"]>["process"];
  state?: () => AudioState;
  on?: boolean;
  db?: Db;
  dataDir?: string;
  publicLinks?: boolean;
  /** Free space of the data volume (a function: read at every check). */
  free?: number | (() => number);
  /** The accounts of an earlier app on the same database: signed in again. */
  family?: Family;
  limits?: Partial<MeetingLimits>;
  /** Stage ③: the runtime the runs use (default: a FakeRuntime with our tools), the stream's re-read. */
  runtime?: FakeRuntime;
  recheckMs?: number;
  /** More of the app's options (e.g. an MCP server's overrides). */
  app?: Partial<Parameters<typeof buildApp>[1]>;
  /** 실시간 번역 (#287): its batches' limits. */
  translation?: Partial<TranslationLimits>;
  /** #286: the provisional worker (a fake — never a process); none: provisional lines are off. */
  liveWorker?: LiveWorkerFactory;
  /**
   * #282: `"production"` — the confirmed units' speech check as the app runs it (the service is given none: its own
   * default). Otherwise the scripted pieces' stand-in, `WHOLE_UNIT`.
   */
  speech?: "production";
  /** #653: `"production"` — the real `unsaid` (default: nothing is missing — scripted answers do not fit their sound). */
  unsaid?: "production";
};

/**
 * #282: the confirmed units' speech check for the scripted pieces — their constant runs are no sound to the real check
 * (it hears silence in them), so every unit counts as speech and is sent whole, as these tests always had it. The
 * check itself is tested with real synthetic sound and `start({ speech: "production" })` (meetings-silence.test.ts).
 */
export const WHOLE_UNIT = (pcm: Buffer): Speech => ({
  voicedMs: Number.POSITIVE_INFINITY,
  lastVoiced: pcm.length >> 1,
  keep: pcm.length >> 1,
});

export async function signInAgain(app: Awaited<ReturnType<typeof buildApp>>, f: Family): Promise<Family> {
  const cookies = {} as Family["cookies"];
  for (const key of Object.keys(f.users) as (keyof Family["users"])[]) {
    const r = await app.inject({
      method: "POST",
      url: "/api/auth/login",
      headers: WRITE,
      payload: { email: f.users[key].email, password: PW },
    });
    expect(r.statusCode).toBe(200);
    cookies[key] = String(r.headers["set-cookie"]).split(";")[0]!;
  }
  return { app, users: f.users, cookies };
}

/**
 * A note with the transcript's lines in it, to see how names are written there: made here, of the meeting as it is read
 * now with its status set to `finalizing` (over, its note is the state alone, #724 C13). No run was given this text:
 * what the minutes' run really got is in the fake runtime's `turnLog` ("the minutes failed: the state alone; made
 * again…", meetings-in-conversation.test.ts).
 */
export const noteWithLines = (app: Awaited<ReturnType<typeof buildApp>>, id: string) => {
  const { view, transcript } = app.meetings!.snapshot(id, { original: true })!;
  return meetingNote({ ...view, status: "finalizing" }, transcript);
};

export async function start(o: Opts = {}) {
  const dataDir = o.dataDir ?? path.join(tmp(), "data");
  const log = logCapture();
  const registry = new RuntimeRegistry();
  const runtime = o.runtime ?? new FakeRuntime({ runTools: true });
  registry.register(runtime);
  const db = o.db ?? createTestDb();
  const clock = { t: Date.UTC(2026, 10, 30, 5, 0, 0) };
  const s = o.runner ? { runner: o.runner, calls: undefined } : scripted(o.script);
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      MASTER_KEY_PATH: path.join(path.dirname(dataDir), "master.key"),
      ...(o.publicLinks ? { PUBLIC_LINKS_ENABLED: "1" } : {}),
    }),
    {
      db,
      runtimes: registry,
      runs: { flushMs: 0 },
      logStream: log.stream,
      // One clock for the meetings and the connection store (a usage limit recorded and compared on the same time).
      connectionsNow: () => clock.t,
      ...o.app,
      meetings: {
        ...(o.recheckMs ? { recheckMs: o.recheckMs } : {}),
        ...(o.translation ? { translation: o.translation } : {}),
        ...(o.liveWorker ? { liveWorker: o.liveWorker } : {}),
        ...(o.speech === "production" ? {} : { speech: WHOLE_UNIT }),
        ...(o.unsaid === "production" ? {} : { unsaid: () => undefined }),
        ...(o.process ? { process: o.process } : { runner: s.runner }),
        state: o.state ?? AVAILABLE,
        start: true,
        now: () => clock.t,
        freeBytes: () => (typeof o.free === "function" ? o.free() : (o.free ?? 100 * 1024 ** 3)),
        // Driven by hand (`idle`): no timer fires on its own.
        limits: { tickMs: 3_600_000, liveTickMs: 3_600_000, ...o.limits },
      },
    },
  );
  closers.push(() => app.close());
  await app.ready();
  const f = o.family ? await signInAgain(app, o.family) : await createFamily(app);
  if (o.on ?? true) app.meetings!.setEnabled(true);
  const api = (cookie: string, method: "POST" | "GET" | "PUT" | "DELETE", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { ...WRITE, cookie, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const create = async (cookie = f.cookies.owner) => {
    const r = await api(cookie, "POST", "/api/meetings", {});
    expect(r.statusCode, r.body).toBe(201);
    return r.json<CreateMeetingResponse>();
  };
  const put = (
    id: string,
    seq: number | string,
    body: Buffer,
    o2: { session?: string | undefined; cookie?: string; sha?: string; type?: string } = {},
  ) =>
    app.inject({
      method: "PUT",
      url: `/api/meetings/${id}/pieces/${seq}`,
      headers: {
        ...WRITE,
        cookie: o2.cookie ?? f.cookies.owner,
        "content-type": o2.type ?? "application/octet-stream",
        ...(o2.session !== undefined ? { [MEETING_SESSION_HEADER]: o2.session } : {}),
        ...(o2.sha ? { [MEETING_SHA_HEADER]: o2.sha } : {}),
      },
      payload: body,
    });
  const upload = async (m: CreateMeetingResponse, seq: number, body: Buffer) => {
    const r = await put(m.conversation.id, seq, body, { session: m.recorderSession });
    expect(r.statusCode, r.body).toBe(201);
    return r;
  };
  const finish = (m: CreateMeetingResponse, lastSeq: number, session = m.recorderSession) =>
    app.inject({
      method: "POST",
      url: `/api/meetings/${m.conversation.id}/finish`,
      headers: {
        ...WRITE,
        cookie: f.cookies.owner,
        "content-type": "application/json",
        [MEETING_SESSION_HEADER]: session,
      },
      payload: { lastSeq },
    });
  const view = async (id: string) =>
    (await api(f.cookies.owner, "GET", `/api/meetings/${id}`)).json<MeetingView>();
  const transcript = async (id: string, since?: number) =>
    (
      await api(
        f.cookies.owner,
        "GET",
        `/api/meetings/${id}/transcript${since === undefined ? "" : `?since=${since}`}`,
      )
    ).json<MeetingTranscript>();
  // As the page shows them: each segment's stored words, then its held ones (`liveTail`); empty ones left out.
  const segments = async (id: string) => {
    const tr = await transcript(id);
    const live = new Map((tr.liveTail ?? []).map((l) => [`${l.seq}-${l.index}`, l.text]));
    return tr.pieces.flatMap((p) =>
      p.segments
        .map((x, i) => ({ ...x, text: x.text + (live.get(`${p.seq}-${i}`) ?? "") }))
        .filter((x) => x.text),
    );
  };
  const idle = () => app.meetings!.idle();
  /**
   * Stage ④: the meeting driven to its end — passes run until it is no longer `finalizing` (the minutes run runs
   * between them, as on the real timer's passes). Its row then.
   */
  const settle = async (id: string, max = 200) => {
    for (let i = 0; i < max; i++) {
      await app.meetings!.idle();
      const m = app.meetings!.get(id);
      if (!m || m.status !== "finalizing") return m;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the meeting did not settle");
  };
  return {
    app,
    db,
    f,
    api,
    create,
    put,
    upload,
    finish,
    view,
    transcript,
    segments,
    idle,
    settle,
    runtime,
    clock,
    dataDir,
    calls: s.calls!,
    log: log.raw,
  };
}

/** 30 s of value `v`, with a quiet 400 ms ending 1 s before the end (where the cut goes). */
export const SPEECH = (v: number, tail = v + 1): [number, number][] => [
  [v, 28_600],
  [0, 400],
  [tail, 1_000],
];
