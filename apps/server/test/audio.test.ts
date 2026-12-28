import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUDIO_CODES,
  AUDIO_EXTERNAL_NOTICE,
  AUDIO_FALLBACK_MODEL,
  AUDIO_LIMITS,
  CSRF_HEADER,
  type MessagePart,
  type Run,
  type UploadedFile,
} from "@agentlee/shared";
import { AUDIO_TRANSCRIBE_TOOL } from "@agentlee/mcp-tools/audio";
import { SKILL_CATALOGUE, SKILL_SECRET_NAMES } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { capSpeakers, clock, mergeTranscript, splitLong, transcriptMarkdown } from "../src/audio/merge.js";
import {
  OPENROUTER_TRANSCRIBE_URL,
  openRouterClient,
  requestTexts,
  type FallbackClient,
} from "../src/audio/openrouter.js";
import {
  AUDIO_DIR,
  AUDIO_LOCK,
  audioState,
  ffmpegOf,
  installAudioModels,
  installAudioPackages,
  pipEnv,
  modelFileUrl,
  modelManifest,
  modelsDir,
  type AudioEnv,
  type AudioState,
} from "../src/audio/packages.js";
import {
  chunkOptions,
  convertOptions,
  modelsEnvVars,
  modelsOptions,
  modelsReport,
  sandboxedAudioRunner,
  wavSeconds,
  workFolders,
  type AudioRunner,
  type Segment,
  type SpeakerTurn,
} from "../src/audio/runner.js";
import {
  AudioFallbackSwitch,
  AudioTranscriber,
  makeAudioWorkdir,
  type AudioServiceOptions,
} from "../src/audio/service.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { inProcessExtractor } from "../src/files/extract.js";
import { buildProfile } from "../src/isolation/sandbox.js";
import { AUDIO_CODE_VALUES } from "../src/observability/policy.js";
import { codexRunConfig } from "../src/runtime/lockdown.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { pythonRuntime } from "../src/mcp/python.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { meterWork } from "./helpers/work-meter.js";

vi.setConfig({ testTimeout: 60_000 });

/**
 * `audio_transcribe` (#173): the tool, its scope and file rules, the merge of speaker turns and words, the stored
 * transcript, the OpenRouter fallback (off unless switched on, a mock — never the network, a synthetic key), the
 * sandbox profiles, and — on macOS with ffmpeg — the real conversion in its sandbox. The real models run only in
 * the `AUDIO_LIVE=1` manual test at the end.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-audio-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function logCapture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of String(chunk).split("\n").filter(Boolean)) lines.push(JSON.parse(l));
      cb();
    },
  });
  return { lines, stream };
}

/** Programs that are never started (scripted runners only). */
const FAKE_ENV: AudioEnv = {
  runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" },
  packages: "/data/audio-packages/p",
  models: { stt: "/data/audio-models/m/stt", diarizer: "/data/audio-models/m/diarizer" },
  ffmpeg: {
    exe: "/opt/homebrew/Cellar/ffmpeg/8/bin/ffmpeg",
    trusted: ["/opt/homebrew/Cellar", "/opt/homebrew/opt"],
  },
};
const AVAILABLE: () => AudioState = () => ({ state: "available", env: FAKE_ENV });
/**
 * The text extractor of these tests: the standard one in this process (`inProcessExtractor` — the same worker, no
 * sandbox), so a stored transcript's text is read on every machine, the Linux CI included (#340: off macOS the
 * sandboxed default answers `extract_unavailable`). No OCR — recordings and transcripts have no pictures to read.
 */
const IN_PROCESS_EXTRACT = inProcessExtractor(() => ({
  available: false,
  reason: "not used in these tests",
}));

/** A minimal M4A: an ISO base media header (`ftyp M4A `) — enough for the upload check; ffmpeg is scripted. */
const M4A = Buffer.concat([
  Buffer.from([0, 0, 0, 0x18]),
  Buffer.from("ftypM4A ", "latin1"),
  Buffer.alloc(512, 0),
]);

/** Host and guest talking in turns; Whisper's words with their own times. */
const TURNS: SpeakerTurn[] = [
  { speaker: 3, start: 0, end: 5.2 },
  { speaker: 0, start: 5.4, end: 12.7 },
  { speaker: 3, start: 13.3, end: 16 },
];
const WORDS: Segment[] = [
  { start: 0, end: 4.9, text: "안녕하세요. 저는 사회자 유나입니다." },
  { start: 5.4, end: 12.5, text: "네, 반갑습니다. 저는 기상 전문가입니다." },
  { start: 13.3, end: 16, text: "그렇군요. 우산을 챙겨야겠네요." },
];

type Calls = {
  convert: number;
  diarize: number;
  transcribe: number;
  chunks: number;
  inputs: string[];
  /** A step that saw its signal aborted (its process group would have been killed). */
  aborted: number;
};

/** A scripted runner: fake ffmpeg, fake diarizer, fake STT. */
function scripted(
  o: {
    seconds?: number;
    turns?: SpeakerTurn[] | "fail";
    /** "hang": a step that runs until its signal is aborted, then answers as a killed process. */
    words?: Segment[] | "fail" | "timeout" | "hang";
    convert?: "decode_failed";
    chunkCount?: number;
    block?: Promise<void>;
  } = {},
) {
  const calls: Calls = { convert: 0, diarize: 0, transcribe: 0, chunks: 0, inputs: [], aborted: 0 };
  const runner: AudioRunner = {
    async convert(job) {
      calls.convert++;
      calls.inputs.push(fs.readFileSync(job.input).subarray(4, 8).toString("latin1"));
      if (o.block) await o.block;
      if (o.convert) return { ok: false, code: "audio_decode_failed" };
      const out = workFolders(job.workdir).out;
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, "audio.wav"), "x");
      return { ok: true, wav: path.join(out, "audio.wav"), seconds: o.seconds ?? 16 };
    },
    async diarize() {
      calls.diarize++;
      return o.turns === "fail" ? { ok: false, code: "audio_failed" } : { ok: true, turns: o.turns ?? TURNS };
    },
    async transcribe(_job, signal) {
      calls.transcribe++;
      if (o.words === "hang") {
        await new Promise<void>((r) => {
          if (signal?.aborted) return r();
          signal?.addEventListener("abort", () => r(), { once: true });
        });
        calls.aborted++;
        return { ok: false, code: "audio_failed" };
      }
      if (o.words === "fail") return { ok: false, code: "audio_failed" };
      if (o.words === "timeout") return { ok: false, code: "audio_timeout" };
      return { ok: true, segments: o.words ?? WORDS };
    },
    async chunks(job) {
      calls.chunks++;
      const dir = workFolders(job.workdir).chunks;
      fs.mkdirSync(dir, { recursive: true });
      const n = o.chunkCount ?? 2;
      return {
        ok: true,
        chunks: Array.from({ length: n }, (_, i) => {
          const file = path.join(dir, `chunk-00${i}.mp3`);
          fs.writeFileSync(file, `mp3-${i}`);
          return { file, start: i * AUDIO_LIMITS.fallbackChunkSeconds };
        }),
      };
    },
  };
  return { runner, calls };
}

async function start(
  o: {
    runner?: AudioRunner;
    state?: () => AudioState;
    fallback?: Parameters<typeof openRouterClient>[0]["fetchImpl"] | "none";
  } = {},
) {
  const dataDir = path.join(tmp(), "data");
  const log = logCapture();
  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime({ runTools: true }));
  const db = createTestDb();
  const s = o.runner ? { runner: o.runner, calls: undefined } : scripted();
  const app = await buildApp(
    loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir, MASTER_KEY_PATH: path.join(tmp(), "master.key") }),
    {
      db,
      runtimes: registry,
      runs: { flushMs: 0 },
      logStream: log.stream,
      extract: { runner: IN_PROCESS_EXTRACT },
      audio: {
        runner: s.runner,
        state: o.state ?? AVAILABLE,
        ...(o.fallback && o.fallback !== "none"
          ? { fallback: openRouterClient({ apiKey: SYNTHETIC_KEY, fetchImpl: o.fallback }) }
          : {}),
      },
    },
  );
  closers.push(() => app.close());
  const f = await createFamily(app);
  const api = (cookie: string, method: "POST" | "GET" | "PUT", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { ...WRITE, cookie, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const send = async (
    cookie: string,
    conversationId: string,
    text: string,
    extra: Record<string, unknown> = {},
  ) => {
    const res = await api(cookie, "POST", `/api/conversations/${conversationId}/messages`, {
      text,
      ...extra,
    });
    expect(res.statusCode, res.body).toBe(201);
    return waitRun(app, (res.json() as { run: Run }).run.id);
  };
  const upload = async (cookie: string, conversationId: string, name: string, body: Buffer | string) => {
    const r = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/files`,
      headers: {
        ...WRITE,
        cookie,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: Buffer.from(body),
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json<UploadedFile>();
  };
  /** An audio file sent with a message (so a run may use it). */
  const sentFile = async (cookie: string, conversationId: string, name = "회의.m4a", body: Buffer = M4A) => {
    const file = await upload(cookie, conversationId, name, body);
    await send(cookie, conversationId, "녹음 보냄", { fileIds: [file.id] });
    return file;
  };
  const scopeOf = async (conversationId: string, userId = f.users.owner.id, cookie = f.cookies.owner) => {
    const r = await send(cookie, conversationId, "안녕");
    // The service only works for a run that is still going: this one is made "still running" again.
    db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(r.run.id);
    return { userId, conversationId, runId: r.run.id };
  };
  const svc = (
    runner: AudioRunner,
    opts: {
      client?: Parameters<typeof openRouterClient>[0]["fetchImpl"];
      on?: boolean;
      sw?: AudioFallbackSwitch;
      allowed?: () => boolean;
      /** The per-call key resolver of the real app (#238) in place of a fixed client. */
      resolve?: () => FallbackClient | undefined;
    } = {},
  ) => {
    const sw = opts.sw ?? new AudioFallbackSwitch(memorySettings());
    if (opts.on) sw.set(true);
    return new AudioTranscriber({
      watchMs: 10,
      db,
      dataDir,
      files: () => app.files,
      runner,
      state: AVAILABLE,
      fallback: {
        switch: sw,
        client: opts.client ? openRouterClient({ apiKey: SYNTHETIC_KEY, fetchImpl: opts.client }) : undefined,
        ...(opts.resolve ? { resolve: opts.resolve } : {}),
        ...(opts.allowed ? { allowed: opts.allowed } : {}),
      },
    });
  };
  return { app, db, f, api, send, upload, sentFile, scopeOf, svc, calls: s.calls, log: log.lines, dataDir };
}

function memorySettings() {
  const m = new Map<string, string>();
  return { get: (k: string) => m.get(k), set: (k: string, v: string) => void m.set(k, v) };
}

async function waitRun(app: App, id: string) {
  for (let i = 0; i < 2000; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      const results = parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
      return { run: r, parts, results };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

/** The JSON array inside the `<external_content>` block of `segments`. */
const segmentsOf = (out: unknown) =>
  JSON.parse(
    String((out as { segments: string }).segments)
      .replace(/^<external_content source="[^"]*">\n/, "")
      .replace(/\n<\/external_content>$/, ""),
  ) as { speaker: string | null; start: number; end: number; text: string }[];

/** `n` sentences of one voice, one every `every` seconds with a short breath between them (#288). */
const sentences = (n: number, every: number): Segment[] =>
  Array.from({ length: n }, (_, i) => ({
    start: i * every,
    end: i * every + every - 0.9,
    text: `문장 ${i}입니다.`,
  }));

/** A synthetic OpenRouter key (never a real one); registered like the server registers `.env` secrets. */
const SYNTHETIC_KEY = "sk-or-v1-SYNTHETIC0000test0000key0000173";
knownSecrets.add(SYNTHETIC_KEY);

/** A mock of OpenRouter's transcription endpoint: records every request, answers verbose_json per piece. */
function mockOpenRouter(answer: (i: number) => Response | Promise<Response> = (i) => verbose(i)) {
  const requests: { url: string; init: RequestInit; form: FormData }[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), init: init!, form: init!.body as FormData });
    return answer(requests.length - 1);
  }) as typeof fetch;
  return { fetchImpl, requests };
}
const verbose = (i: number) =>
  Response.json({
    text: `조각 ${i}`,
    segments: [
      { id: 0, start: 1, end: 4, text: ` 조각 ${i} 첫 문장` },
      { id: 1, start: 5, end: 9, text: ` 조각 ${i} 둘째 문장` },
    ],
  });

// ---- the tool and its place in the catalogue ---------------------------------------------------------------

describe("audio_transcribe: the tool (#173)", () => {
  it("is the audio-transcription skill's server tool: strict input, fixed codes, the key's env name", () => {
    expect(SKILL_CATALOGUE.find((e) => e.name === "audio-transcription")).toMatchObject({
      status: "tools",
      finance: false,
      issue: "#173",
      secrets: ["OPENROUTER_API_KEY"],
    });
    expect(SKILL_SECRET_NAMES).toContain("OPENROUTER_API_KEY");
    expect(Object.keys(AUDIO_TRANSCRIBE_TOOL.input).sort()).toEqual([
      "diarize",
      "fileId",
      "language",
      "maxSpeakers",
      "threshold",
    ]);
    for (const c of AUDIO_CODES) expect(AUDIO_CODE_VALUES.has(c), c).toBe(true);
    // The tool tells the model to say so when the words were transcribed outside.
    expect(AUDIO_TRANSCRIBE_TOOL.description).toContain(AUDIO_EXTERNAL_NOTICE);
  });

  it("offered with 'all' (a youth account too — not a finance skill), not without the permission or when off", async () => {
    const t = await start();
    const { app, f, api } = t;
    expect(app.mcp!.toolNamesFor(f.users.owner.id)).toContain("audio_transcribe");
    const son = app.users!.create({
      email: "son@matrix.test",
      name: "아들",
      role: "member",
      passwordHash: "x",
      youth: true,
    });
    expect(app.mcp!.toolNamesFor(son.id)).toContain("audio_transcribe");
    const set = await api(f.cookies.admin, "PUT", `/api/admin/users/${f.users.stranger.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(set.statusCode, set.body).toBe(200);
    expect(app.mcp!.toolNamesFor(f.users.stranger.id)).not.toContain("audio_transcribe");
    // The server switch (#35) takes it from everyone.
    const off = await api(f.cookies.admin, "PUT", "/api/admin/skills/audio-transcription", {
      enabled: false,
    });
    expect(off.statusCode, off.body).toBe(200);
    expect(app.mcp!.toolNamesFor(f.users.owner.id)).not.toContain("audio_transcribe");
    const skills = off.json<{ skills: { name: string; status: string; enabled: boolean }[] }>().skills;
    expect(skills.find((s) => s.name === "audio-transcription")).toMatchObject({
      status: "available",
      enabled: false,
    });
  });

  it("not offered until installed; the admin sees why; tests never read the real install", async () => {
    for (const st of ["not_installed", "needs_python", "needs_ffmpeg", "unavailable"] as const) {
      const t = await start({ state: () => ({ state: st, reason: "x" }) });
      expect(t.app.mcp!.toolNamesFor(t.f.users.owner.id)).not.toContain("audio_transcribe");
      const skills = (await t.api(t.f.cookies.admin, "GET", "/api/admin/skills")).json<{
        skills: { name: string; status: string }[];
      }>().skills;
      expect(skills.find((s) => s.name === "audio-transcription")?.status).toBe(st);
    }
    // The state from the configuration: not macOS; no python; no ffmpeg; nothing installed in a fresh DATA_DIR.
    const data = tmp();
    expect(audioState(undefined, data, undefined, "linux").state).toBe("unavailable");
    expect(audioState(undefined, data, undefined, "darwin").state).toBe("needs_python");
    const py = pythonRuntime(process.env.TEST_SKILL_PYTHON ?? findPython());
    if (py.ok) {
      expect(audioState(py.runtime.exe, data, "/nope/ffmpeg", "darwin").state).toBe("needs_ffmpeg");
      if (fs.existsSync("/opt/homebrew/bin/ffmpeg"))
        expect(audioState(py.runtime.exe, data, undefined, "darwin")).toMatchObject({
          state: "not_installed",
        });
    }
  });
});

// ---- a call ------------------------------------------------------------------------------------------------

describe("audio_transcribe: a call (#173)", () => {
  it("an attached m4a → speaker-labelled segments, the transcript stored as a markdown file of the reply", async () => {
    const s = scripted();
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const r = await t.send(t.f.cookies.owner, c.id, `/audio ${file.id}`);
    const res = r.results[0]!;
    expect(res.isError, JSON.stringify(res.output)).not.toBe(true);
    const out = res.output as Record<string, unknown>;
    expect(out).toMatchObject({
      status: "ok",
      stt: "local",
      externalTranscription: false,
      diarization: "local",
      language: "ko",
      durationSeconds: 16,
      speakers: 2,
      segmentCount: 3,
      segmentsTruncated: false,
      transcriptTruncated: false,
    });
    expect(out.notice).toBeUndefined();
    expect(String(out.segments)).toMatch(/^<external_content source="audio_transcribe">/);
    // Renamed by first appearance: the diarizer's raw channel numbers (3, 0) never show.
    expect(segmentsOf(out).map((x) => x.speaker)).toEqual(["speaker_1", "speaker_2", "speaker_1"]);
    expect(segmentsOf(out)[1]).toEqual({ speaker: "speaker_2", start: 5.4, end: 12.5, text: WORDS[1]!.text });
    // The input copy was the uploaded file itself (checked against its hash on the way).
    expect(s.calls.inputs).toEqual(["ftyp"]);
    const tf = out.transcriptFile as { fileId: string; name: string; url: string };
    expect(tf.name).toBe("회의-대본.md");
    const row = t.app.files!.get(tf.fileId)!;
    expect(row).toMatchObject({ kind: "md", conversationId: c.id, messageId: r.run.assistantMessageId });
    const md = (await t.app.inject({ url: tf.url, headers: { ...LOCAL, cookie: t.f.cookies.owner } })).body;
    expect(md).toContain("# 회의 — 대본");
    expect(md).toContain("**[00:00:05] speaker_2:** 네, 반갑습니다.");
    expect(md).not.toContain("외부 전사");
    // Its text is read without a file tool (#340): the one callback of every made file queues it.
    await t.app.fileExtracts!.idle();
    const read = t.app.fileExtracts!.get(tf.fileId);
    expect(read).toMatchObject({ status: "ok", code: null });
    expect(read!.characters).toBeGreaterThan(0);
    // The working folder is gone.
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
    // The log: fixed values only — never the file id, its name or a word.
    const line = t.log.find((l) => l.msg === "audio.finished")!;
    expect(line).toMatchObject({ audioCode: "audio_ok", audioStt: "local", audioDiarization: "local" });
    // (The upload's own extraction line has its file id, as every upload's does — #48; not this tool's.)
    const all = JSON.stringify(t.log.filter((l) => l.msg === "audio.finished" || l.msg === "tool.finished"));
    for (const w of [file.id, "회의", "사회자", "반갑습니다", tf.fileId]) expect(all).not.toContain(w);
  });

  it("diarize: false → no speakers; a failed diarization keeps the words (diarization: failed)", async () => {
    const s = scripted();
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const off = await t.svc(s.runner).run(scope, { fileId: file.id, diarize: false });
    expect(off.ok).toBe(true);
    const o1 = (off as { output: Record<string, unknown> }).output;
    expect(o1).toMatchObject({ diarization: "off", speakers: 0 });
    expect(segmentsOf(o1).every((x) => x.speaker === null)).toBe(true);
    expect(s.calls.diarize).toBe(0);
    const failing = scripted({ turns: "fail" });
    const r = await t.svc(failing.runner).run(scope, { fileId: file.id });
    expect((r as { output: Record<string, unknown> }).output).toMatchObject({
      diarization: "failed",
      speakers: 0,
    });
  });

  it("refuses other users' and conversations' files, unsent files, non-audio files, bad input — before anything runs", async () => {
    const s = scripted();
    const t = await start({ runner: s.runner });
    const mine = t.app.conversations!.create(t.f.users.owner.id);
    const other = t.app.conversations!.create(t.f.users.owner.id);
    const theirs = t.app.conversations!.create(t.f.users.stranger.id);
    const inOther = await t.sentFile(t.f.cookies.owner, other.id);
    const strangers = await t.sentFile(t.f.cookies.stranger, theirs.id);
    const unsent = await t.upload(t.f.cookies.owner, mine.id, "몰래.m4a", M4A);
    const text = await t.upload(t.f.cookies.owner, mine.id, "메모.txt", "그냥 메모\n");
    await t.send(t.f.cookies.owner, mine.id, "메모", { fileIds: [text.id] });
    const scope = await t.scopeOf(mine.id);
    const svc = t.svc(s.runner);
    for (const id of [inOther.id, strangers.id, unsent.id, "nope"])
      expect(await svc.run(scope, { fileId: id })).toEqual({ ok: false, code: "audio_file_not_found" });
    expect(await svc.run(scope, { fileId: text.id })).toEqual({ ok: false, code: "audio_unsupported_kind" });
    for (const bad of [
      {},
      { fileId: "" },
      { fileId: unsent.id, extra: 1 },
      { fileId: unsent.id, language: "korean" },
      { fileId: unsent.id, maxSpeakers: 9 },
      { fileId: unsent.id, threshold: 0.99 },
    ])
      expect(await svc.run(scope, bad), JSON.stringify(bad)).toEqual({ ok: false, code: "audio_bad_input" });
    // Another user's run scope on my conversation.
    expect(await svc.run({ ...scope, userId: t.f.users.stranger.id }, { fileId: unsent.id })).toEqual({
      ok: false,
      code: "audio_not_allowed",
    });
    expect(s.calls.convert).toBe(0);
    // Not installed: a fixed code, nothing runs.
    const notInstalled = new AudioTranscriber({
      db: t.db,
      dataDir: t.dataDir,
      files: () => t.app.files,
      runner: s.runner,
      state: () => ({ state: "not_installed", reason: "x" }),
      fallback: { switch: new AudioFallbackSwitch(memorySettings()) },
    });
    expect(await notInstalled.run(scope, { fileId: unsent.id })).toEqual({
      ok: false,
      code: "audio_not_installed",
    });
    expect(s.calls.convert).toBe(0);
  });

  it("too long, empty, undecodable: fixed codes; one transcription at a time (audio_busy)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const long = scripted({ seconds: AUDIO_LIMITS.maxSeconds + 1 });
    expect(await t.svc(long.runner).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_too_long",
    });
    expect(long.calls.transcribe).toBe(0);
    expect(await t.svc(scripted({ seconds: 0 }).runner).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_empty",
    });
    expect(
      await t.svc(scripted({ convert: "decode_failed" }).runner).run(scope, { fileId: file.id }),
    ).toEqual({
      ok: false,
      code: "audio_decode_failed",
    });
    let release!: () => void;
    const blocked = scripted({ block: new Promise<void>((r) => (release = r)) });
    const svc = t.svc(blocked.runner);
    const first = svc.run(scope, { fileId: file.id });
    const strangerConv = t.app.conversations!.create(t.f.users.stranger.id);
    const theirs = await t.sentFile(t.f.cookies.stranger, strangerConv.id);
    const theirScope = await t.scopeOf(strangerConv.id, t.f.users.stranger.id, t.f.cookies.stranger);
    expect(await svc.run(theirScope, { fileId: theirs.id })).toEqual({ ok: false, code: "audio_busy" });
    release();
    expect((await first).ok).toBe(true);
    expect((await svc.run(theirScope, { fileId: theirs.id })).ok).toBe(true);
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
  });

  it("known secrets are taken out of the words, the returned segments and the stored transcript", async () => {
    const secret = "zzSYNTHaudio173secretvalue";
    knownSecrets.add(secret);
    const s = scripted({ words: [{ start: 0, end: 3, text: `제 비밀번호는 ${secret} 입니다` }] });
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const r = await t.svc(s.runner).run(scope, { fileId: file.id });
    expect(JSON.stringify(r)).not.toContain(secret);
    const tf = (r as { output: { transcriptFile: { fileId: string } } }).output.transcriptFile;
    const stored = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(tf.fileId)!), "utf8");
    expect(stored).not.toContain(secret);
    expect(stored).toContain("제 비밀번호는");
  });

  it("a secret on the 2,000-character boundary is taken out whole (scrubbed before splitting) — review 1", async () => {
    const secret = "sk-or-v1-BOUNDARYsynthetic0000secret0000173zz";
    knownSecrets.add(secret);
    // The secret starts 20 characters before the old cut.
    const text = `${"가".repeat(AUDIO_LIMITS.segmentChars - 20)}${secret} 끝말`;
    const s = scripted({ words: [{ start: 0, end: 30, text }] });
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const r = await t.svc(s.runner).run(scope, { fileId: file.id });
    expect(r.ok).toBe(true);
    const out = (r as { output: Record<string, unknown> }).output;
    const head = secret.slice(0, 16);
    expect(JSON.stringify(out)).not.toContain(head);
    const tf = out.transcriptFile as { fileId: string };
    const stored = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(tf.fileId)!), "utf8");
    expect(stored).not.toContain(head);
    expect(stored).toContain("끝말");
  });

  it("a long segment is split, never cut: every word is in the segments and the transcript (review 1)", async () => {
    const words = Array.from({ length: 700 }, (_, i) => `w${i}`).join(" "); // ~3,400 characters
    const s = scripted({ words: [{ start: 0, end: 600, text: words }] });
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const r = await t.svc(s.runner).run(scope, { fileId: file.id, diarize: false });
    const out = (r as { output: Record<string, unknown> }).output;
    expect(out).toMatchObject({ segmentsTruncated: false, transcriptTruncated: false });
    const segs = segmentsOf(out);
    expect(segs.length).toBeGreaterThan(1);
    // Exact slices: joined with nothing between them they are the original text.
    expect(segs.map((x) => x.text).join("")).toBe(words);
    const tf = out.transcriptFile as { fileId: string };
    const stored = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(tf.fileId)!), "utf8");
    expect(stored).toContain("w699");
  });

  it("one voice for 180 s: lines of at most 60 s in the answer and the stored transcript, no word lost (#288)", async () => {
    const said = sentences(40, 4.5);
    const s = scripted({ words: said, turns: [{ speaker: 0, start: 0, end: 180 }], seconds: 180 });
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const r = await t.svc(s.runner).run(await t.scopeOf(c.id), { fileId: file.id });
    const out = (r as { output: Record<string, unknown> }).output;
    const segs = segmentsOf(out);
    expect(segs.map((x) => x.start)).toEqual([0, 58.5, 117, 175.5]);
    for (const x of segs) expect(x.end - x.start).toBeLessThanOrEqual(60);
    expect(segs.map((x) => x.text).join(" ")).toBe(said.map((x) => x.text).join(" "));
    expect(out).toMatchObject({ speakers: 1, segmentCount: 4 });
    const tf = out.transcriptFile as { fileId: string };
    const stored = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(tf.fileId)!), "utf8");
    expect(stored.match(/^\*\*\[[\d:]+\] speaker_1:\*\*/gm)).toEqual([
      "**[00:00:00] speaker_1:**",
      "**[00:00:58] speaker_1:**",
      "**[00:01:57] speaker_1:**",
      "**[00:02:55] speaker_1:**",
    ]);
  });

  it("a known value said across the 60 s cut is still taken out: that recording keeps its long lines (#288)", async () => {
    const said = sentences(40, 4.5);
    // Sentence 12 ends the first line and sentence 13 starts the second (the test above): the value lies across.
    said[12]!.text = "암호는 zzSYNTH288 first";
    said[13]!.text = "second half 입니다";
    knownSecrets.add("zzSYNTH288 first second half");
    const s = scripted({ words: said, turns: [{ speaker: 0, start: 0, end: 180 }], seconds: 180 });
    const t = await start({ runner: s.runner });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const r = await t.svc(s.runner).run(await t.scopeOf(c.id), { fileId: file.id });
    const out = (r as { output: Record<string, unknown> }).output;
    const tf = out.transcriptFile as { fileId: string };
    const stored = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(tf.fileId)!), "utf8");
    for (const text of [JSON.stringify(out), stored]) {
      expect(text).not.toContain("zzSYNTH288");
      expect(text).not.toContain("second half");
      expect(text).toContain("암호는 [숨김] 입니다");
      expect(text).toContain("문장 39입니다.");
    }
  });

  it("a working folder that cannot be measured, or holds too many entries, stops the call (review 2)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const mk = (measure: AudioServiceOptions["measure"], watchMs: number, runner: AudioRunner) =>
      new AudioTranscriber({
        db: t.db,
        dataDir: t.dataDir,
        files: () => t.app.files,
        runner,
        state: AVAILABLE,
        fallback: { switch: new AudioFallbackSwitch(memorySettings()) },
        watchMs,
        ...(measure ? { measure } : {}),
      });
    // An EACCES while listing (folderUsage reports `blocked`), during a running step: the watch stops it.
    const h1 = scripted({ words: "hang" });
    expect(
      await mk(() => ({ bytes: 0, entries: 1, blocked: h1.calls.transcribe > 0 }), 10, h1.runner).run(scope, {
        fileId: file.id,
      }),
    ).toEqual({ ok: false, code: "audio_disk_limit" });
    expect(h1.calls.aborted).toBe(1);
    // Too many entries.
    const h2 = scripted({ words: "hang" });
    expect(
      await mk(
        () => ({ bytes: 0, entries: AUDIO_LIMITS.workEntries + 1, blocked: false }),
        10,
        h2.runner,
      ).run(scope, {
        fileId: file.id,
      }),
    ).toEqual({ ok: false, code: "audio_disk_limit" });
    // The measurement itself throws.
    const h3 = scripted({ words: "hang" });
    expect(
      await mk(
        () => {
          throw new Error("EACCES");
        },
        10,
        h3.runner,
      ).run(scope, { fileId: file.id }),
    ).toEqual({ ok: false, code: "audio_disk_limit" });
    // No watch tick at all (a long interval): the measurement at the end of a step still catches it, and nothing
    // is stored.
    let overAfterConvert = false;
    const s = scripted();
    const runner: AudioRunner = {
      ...s.runner,
      convert: async (job, signal) => {
        const r = await s.runner.convert(job, signal);
        overAfterConvert = true;
        return r;
      },
    };
    const before = t.app.files!.list(c.id).length;
    expect(
      await mk(
        () => ({ bytes: overAfterConvert ? AUDIO_LIMITS.workBytes + 1 : 0, entries: 1, blocked: false }),
        1_000_000,
        runner,
      ).run(scope, { fileId: file.id }),
    ).toEqual({ ok: false, code: "audio_disk_limit" });
    expect(s.calls.transcribe).toBe(0);
    expect(t.app.files!.list(c.id)).toHaveLength(before);
    // And for real: an unreadable folder inside the working folder (folderUsage → blocked).
    const h5 = scripted({ words: "hang" });
    const real: AudioRunner = {
      ...h5.runner,
      transcribe: async (job, signal) => {
        const locked = path.join(job.workdir, "out", "locked");
        fs.mkdirSync(locked);
        fs.chmodSync(locked, 0o000);
        return h5.runner.transcribe(job, signal);
      },
    };
    expect(await mk(undefined, 10, real).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_disk_limit",
    });
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
  });

  it("an interrupt while the transcript waits for the file-write lock (a backup): nothing is stored (review 2)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const before = t.app.files!.list(c.id).length;
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    // A backup holds the lock.
    const backup = t.app.fileWrites.exclusive(async () => {
      held();
      await new Promise<void>((r) => (release = r));
    });
    await holding;
    // The watch is slow here: only the guard inside the lock can catch the run ending.
    const svc = new AudioTranscriber({
      db: t.db,
      dataDir: t.dataDir,
      files: () => t.app.files,
      runner: scripted().runner,
      state: AVAILABLE,
      fallback: { switch: new AudioFallbackSwitch(memorySettings()) },
      watchMs: 1_000_000,
    });
    const p = svc.run(scope, { fileId: file.id });
    // Everything up to the store is instant; the call is now waiting for the lock.
    await new Promise((r) => setTimeout(r, 200));
    t.db.$client.prepare("UPDATE runs SET ended_at = 1 WHERE id = ?").run(scope.runId);
    release();
    await backup;
    expect(await p).toEqual({ ok: false, code: "audio_cancelled" });
    expect(t.app.files!.list(c.id)).toHaveLength(before);
    // No temp file left behind either.
    expect(fs.readdirSync(path.join(t.dataDir, "uploads-tmp"))).toEqual([]);
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
  });

  it("the working folder over its budget stops the call (audio_disk_limit)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(scope.runId);
    const s = scripted({ words: "hang" });
    const runner: AudioRunner = {
      ...s.runner,
      transcribe: async (job, signal) => {
        // A sparse file reported at its full length: over the budget at once.
        const fd = fs.openSync(path.join(job.workdir, "out", "big.bin"), "w");
        fs.ftruncateSync(fd, AUDIO_LIMITS.workBytes + 1);
        fs.closeSync(fd);
        return s.runner.transcribe(job, signal);
      },
    };
    expect(await t.svc(runner).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_disk_limit",
    });
    expect(s.calls.aborted).toBe(1);
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
  });

  it("the sweep removes working folders left by an earlier process", async () => {
    const t = await start();
    const left = makeAudioWorkdir(t.dataDir);
    fs.writeFileSync(path.join(left, "in", "input.m4a"), "x");
    fs.chmodSync(path.join(left, "in"), 0o500);
    expect(t.svc(scripted().runner).sweep()).toBe(true);
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
  });
});

// ---- stopping a call -------------------------------------------------------------------------------------------

describe("audio_transcribe: a call stops with its run (#173 review 1)", () => {
  it("interrupting the run kills the step, sends nothing outside, stores nothing, frees the slot", async () => {
    const or = mockOpenRouter();
    const hang = scripted({ words: "hang" });
    const t = await start({ runner: hang.runner, fallback: or.fetchImpl });
    // The fallback is on: before the fix the killed local step went on to OpenRouter and stored a transcript.
    expect((await t.api(t.f.cookies.admin, "PUT", "/api/admin/audio", { fallback: true })).statusCode).toBe(
      200,
    );
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const filesBefore = t.app.files!.list(c.id).length;
    const res = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/messages`, {
      text: `/audio ${file.id}`,
    });
    const runId = (res.json() as { run: Run }).run.id;
    for (let i = 0; i < 500 && hang.calls.transcribe === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(hang.calls.transcribe).toBe(1);
    const stop = await t.api(t.f.cookies.owner, "POST", `/api/runs/${runId}/interrupt`);
    expect(stop.statusCode, stop.body).toBe(200);
    for (let i = 0; i < 500 && !t.log.some((l) => l.msg === "audio.finished"); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(hang.calls.aborted).toBe(1);
    expect(t.log.find((l) => l.msg === "audio.finished")).toMatchObject({ audioCode: "audio_cancelled" });
    expect(or.requests).toHaveLength(0);
    expect(hang.calls.chunks).toBe(0);
    expect(t.app.files!.list(c.id)).toHaveLength(filesBefore);
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
  });

  /** Sends `/audio <id>` without waiting for the run; returns its id. */
  const startAudio = async (t: Awaited<ReturnType<typeof start>>, cid: string, fileId: string) => {
    const res = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${cid}/messages`, {
      text: `/audio ${fileId}`,
    });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { run: Run }).run.id;
  };
  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 1000 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
    expect(cond()).toBe(true);
  };

  it("interrupt while the transcript waits for the store lock (after the last external answer): nothing stored (review 3)", async () => {
    for (let round = 0; round < 3; round++) {
      const or = mockOpenRouter();
      const failing = scripted({ words: "fail", chunkCount: 2 });
      const t = await start({ runner: failing.runner, fallback: or.fetchImpl });
      expect((await t.api(t.f.cookies.admin, "PUT", "/api/admin/audio", { fallback: true })).statusCode).toBe(
        200,
      );
      const c = t.app.conversations!.create(t.f.users.owner.id);
      const file = await t.sentFile(t.f.cookies.owner, c.id);
      const before = t.app.files!.list(c.id).length;
      // A backup holds the file-write lock: the call gets through every external answer, then waits to store.
      let release!: () => void;
      let held!: () => void;
      const holding = new Promise<void>((r) => (held = r));
      const backup = t.app.fileWrites.exclusive(async () => {
        held();
        await new Promise<void>((r) => (release = r));
      });
      await holding;
      const runId = await startAudio(t, c.id, file.id);
      await until(() => or.requests.length === 2);
      await new Promise((r) => setTimeout(r, 50));
      const stop = await t.api(t.f.cookies.owner, "POST", `/api/runs/${runId}/interrupt`);
      expect(stop.statusCode, stop.body).toBe(200);
      await new Promise((r) => setTimeout(r, 100));
      release();
      await backup;
      await until(() => t.log.some((l) => l.msg === "audio.finished"));
      expect(t.log.find((l) => l.msg === "audio.finished")).toMatchObject({ audioCode: "audio_cancelled" });
      expect(t.app.files!.list(c.id)).toHaveLength(before);
      await waitRun(t.app, runId);
      expect(t.app.runs!.get(runId)!.status).toBe("interrupted");
      expect(t.app.files!.list(c.id)).toHaveLength(before);
    }
  });

  it("interrupt during the local step, the step then returns on its own: no external send, nothing stored (review 3)", async () => {
    const or = mockOpenRouter();
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    const s = scripted({ words: "fail", chunkCount: 2 });
    let started = false;
    // A local step that ignores its signal and fails only when the test lets it (as if the process exited by itself).
    const runner: AudioRunner = {
      ...s.runner,
      transcribe: async (job, signal) => {
        started = true;
        await gate;
        return s.runner.transcribe(job, signal);
      },
    };
    const t = await start({ runner, fallback: or.fetchImpl });
    expect((await t.api(t.f.cookies.admin, "PUT", "/api/admin/audio", { fallback: true })).statusCode).toBe(
      200,
    );
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const before = t.app.files!.list(c.id).length;
    const runId = await startAudio(t, c.id, file.id);
    await until(() => started);
    const stop = await t.api(t.f.cookies.owner, "POST", `/api/runs/${runId}/interrupt`);
    expect(stop.statusCode, stop.body).toBe(200);
    // At once — before any watch tick could notice.
    finish();
    await until(() => t.log.some((l) => l.msg === "audio.finished"));
    expect(t.log.find((l) => l.msg === "audio.finished")).toMatchObject({ audioCode: "audio_cancelled" });
    expect(or.requests).toHaveLength(0);
    expect(s.calls.chunks).toBe(0);
    expect(t.app.files!.list(c.id)).toHaveLength(before);
    await waitRun(t.app, runId);
    expect(t.app.runs!.get(runId)!.status).toBe("interrupted");
  });

  it("the run ending, the caller's signal, a lost permission: each stops the step (audio_cancelled), slot freed", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    // A run that is still open (its row has no end time).
    const scope = await t.scopeOf(c.id);
    const reopen = () =>
      t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(scope.runId);
    const end = () => t.db.$client.prepare("UPDATE runs SET ended_at = 1 WHERE id = ?").run(scope.runId);
    reopen();
    const waitCalled = async (h: ReturnType<typeof scripted>) => {
      for (let i = 0; i < 500 && h.calls.transcribe === 0; i++) await new Promise((r) => setTimeout(r, 5));
    };
    // 1) The run ends while Whisper runs.
    const h1 = scripted({ words: "hang" });
    const svc1 = t.svc(h1.runner);
    const p1 = svc1.run(scope, { fileId: file.id });
    await waitCalled(h1);
    end();
    expect(await p1).toEqual({ ok: false, code: "audio_cancelled" });
    expect(h1.calls.aborted).toBe(1);
    reopen();
    // 2) The caller aborts.
    const h2 = scripted({ words: "hang" });
    const ac = new AbortController();
    const p2 = t.svc(h2.runner).run(scope, { fileId: file.id }, { signal: ac.signal });
    await waitCalled(h2);
    ac.abort();
    expect(await p2).toEqual({ ok: false, code: "audio_cancelled" });
    // 3) The permission goes (the MCP service's alive check).
    let allowed = true;
    const h3 = scripted({ words: "hang" });
    const fine = scripted();
    // Hangs the first time only (the second call shows the slot was freed).
    const svc3 = t.svc({
      ...h3.runner,
      transcribe: (job, signal) =>
        (h3.calls.transcribe === 0 ? h3.runner : fine.runner).transcribe(job, signal),
    });
    const p3 = svc3.run(scope, { fileId: file.id }, { alive: () => allowed });
    await waitCalled(h3);
    allowed = false;
    expect(await p3).toEqual({ ok: false, code: "audio_cancelled" });
    // The slot is free again, the folders are gone.
    expect((await svc3.run(scope, { fileId: file.id })).ok).toBe(true);
    expect(fs.readdirSync(path.join(t.dataDir, "audio-scratch"))).toEqual([]);
    // A run that already ended: refused before anything runs.
    end();
    const h4 = scripted();
    expect(await t.svc(h4.runner).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_cancelled",
    });
    expect(h4.calls.convert).toBe(0);
  });

  it("the run ending after the words came, before storing: nothing is stored", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(scope.runId);
    const s = scripted();
    let open = true;
    const runner: AudioRunner = {
      ...s.runner,
      transcribe: async (job, signal) => {
        const r = await s.runner.transcribe(job, signal);
        open = false;
        return r;
      },
    };
    const before = t.app.files!.list(c.id).length;
    expect(await t.svc(runner).run(scope, { fileId: file.id }, { alive: () => open })).toEqual({
      ok: false,
      code: "audio_cancelled",
    });
    expect(t.app.files!.list(c.id)).toHaveLength(before);
  });

  it("the fallback: switch off (or permission gone) before the next piece → no more sends; mid-request → aborted", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(scope.runId);
    // Off after the first piece: the second is never sent.
    const sw = new AudioFallbackSwitch(memorySettings());
    const or = mockOpenRouter((i) => {
      if (i === 0) sw.set(false);
      return verbose(i);
    });
    const r = await t
      .svc(scripted({ words: "fail", chunkCount: 3 }).runner, { client: or.fetchImpl, on: true, sw })
      .run(scope, { fileId: file.id });
    expect(r).toEqual({ ok: false, code: "audio_failed" });
    expect(or.requests).toHaveLength(1);
    // The user's permission goes after the first piece.
    let allowed = true;
    const or2 = mockOpenRouter((i) => {
      if (i === 0) allowed = false;
      return verbose(i);
    });
    const r2 = await t
      .svc(scripted({ words: "fail", chunkCount: 3 }).runner, {
        client: or2.fetchImpl,
        on: true,
        allowed: () => allowed,
      })
      .run(scope, { fileId: file.id });
    expect(r2).toEqual({ ok: false, code: "audio_failed" });
    expect(or2.requests).toHaveLength(1);
    // Off while a request is in flight: that request's signal is aborted.
    const sw3 = new AudioFallbackSwitch(memorySettings());
    let sawAbort = false;
    const slow = (async (_u: string | URL | Request, init?: RequestInit) => {
      sw3.set(false);
      await new Promise<void>((res) => init!.signal!.addEventListener("abort", () => res(), { once: true }));
      sawAbort = true;
      throw new DOMException("aborted", "AbortError");
    }) as typeof fetch;
    const r3 = await t
      .svc(scripted({ words: "fail", chunkCount: 2 }).runner, { client: slow, on: true, sw: sw3 })
      .run(scope, { fileId: file.id });
    expect(r3).toEqual({ ok: false, code: "audio_failed" });
    expect(sawAbort).toBe(true);
  });
});

// ---- the key, resolved per piece (#238 review 1) ---------------------------------------------------------------

describe("audio_transcribe: the OpenRouter key is resolved again for every piece (#238)", () => {
  const ADMIN_KEY = "sk-or-v1-SYNTHETIC0000test0000admin000238";
  const ENV_KEY = "sk-or-v1-SYNTHETIC0000test0000envkey00238";
  knownSecrets.add(ADMIN_KEY);
  knownSecrets.add(ENV_KEY);

  it("the admin's key deleted after the first piece: the rest go with .env's; with no key left, nothing more is sent", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    for (const fallbackToEnv of [true, false]) {
      t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(scope.runId);
      let keys: string[] = [ADMIN_KEY, ENV_KEY];
      if (!fallbackToEnv) keys = [ADMIN_KEY];
      const or = mockOpenRouter((i) => {
        if (i === 0) keys = keys.slice(1); // the admin's key is deleted while the first piece is in flight
        return verbose(i);
      });
      const resolve = () =>
        keys[0] ? openRouterClient({ apiKey: keys[0], fetchImpl: or.fetchImpl }) : undefined;
      const r = await t
        .svc(scripted({ words: "fail", chunkCount: 3 }).runner, { on: true, resolve })
        .run(scope, { fileId: file.id });
      const auth = or.requests.map((q) => new Headers(q.init.headers).get("authorization"));
      if (fallbackToEnv) {
        expect(r.ok).toBe(true);
        expect(auth).toEqual([`Bearer ${ADMIN_KEY}`, `Bearer ${ENV_KEY}`, `Bearer ${ENV_KEY}`]);
      } else {
        expect(r).toEqual({ ok: false, code: "audio_fallback_failed" });
        expect(auth).toEqual([`Bearer ${ADMIN_KEY}`]);
      }
    }
  });
});

// ---- the fallback -------------------------------------------------------------------------------------------

describe("audio_transcribe: the OpenRouter fallback (#173)", () => {
  it("off by default: a local failure is audio_failed / audio_timeout and nothing is sent", async () => {
    const or = mockOpenRouter();
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    const failing = scripted({ words: "fail" });
    // A key but the switch off; the switch on but no key.
    expect(await t.svc(failing.runner, { client: or.fetchImpl }).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_failed",
    });
    expect(await t.svc(failing.runner, { on: true }).run(scope, { fileId: file.id })).toEqual({
      ok: false,
      code: "audio_failed",
    });
    expect(
      await t
        .svc(scripted({ words: "timeout" }).runner, { client: or.fetchImpl })
        .run(scope, { fileId: file.id }),
    ).toEqual({ ok: false, code: "audio_timeout" });
    expect(or.requests).toHaveLength(0);
    expect(failing.calls.chunks).toBe(0);
  });

  it("on, with a key: only after the local Whisper failed — MP3 pieces, times shifted, local speakers, marked external", async () => {
    const or = mockOpenRouter();
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const file = await t.sentFile(t.f.cookies.owner, c.id);
    const scope = await t.scopeOf(c.id);
    // Local success with the fallback on: nothing is sent.
    const ok = scripted();
    expect(
      (await t.svc(ok.runner, { client: or.fetchImpl, on: true }).run(scope, { fileId: file.id })).ok,
    ).toBe(true);
    expect(or.requests).toHaveLength(0);
    const turns: SpeakerTurn[] = [
      { speaker: 1, start: 0, end: 300 },
      { speaker: 0, start: 600, end: 900 },
    ];
    const failing = scripted({ words: "fail", turns, chunkCount: 2, seconds: 900 });
    const r = await t
      .svc(failing.runner, { client: or.fetchImpl, on: true })
      .run(scope, { fileId: file.id, language: "en" });
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const out = (r as { output: Record<string, unknown> }).output;
    expect(out).toMatchObject({
      stt: "openrouter",
      externalTranscription: true,
      notice: AUDIO_EXTERNAL_NOTICE,
      diarization: "local",
      language: "en",
    });
    const segs = segmentsOf(out);
    // Piece 1 starts at 600 s: its times are shifted; the speakers are the local diarizer's.
    expect(segs.map((x) => [x.speaker, x.start])).toEqual([
      ["speaker_1", 1],
      ["speaker_2", 601],
    ]);
    expect(segs[0]!.text).toBe("조각 0 첫 문장 조각 0 둘째 문장");
    expect(or.requests).toHaveLength(2);
    const md = fs.readFileSync(
      t.app.files!.pathOf(t.app.files!.get((out.transcriptFile as { fileId: string }).fileId)!),
      "utf8",
    );
    expect(md).toContain(AUDIO_EXTERNAL_NOTICE);
    // A failed piece fails the call (no partial transcript passed off as whole).
    const bad = mockOpenRouter((i) => (i === 1 ? new Response("{}", { status: 500 }) : verbose(i)));
    expect(
      await t
        .svc(scripted({ words: "fail" }).runner, { client: bad.fetchImpl, on: true })
        .run(scope, { fileId: file.id }),
    ).toEqual({ ok: false, code: "audio_fallback_failed" });
  });

  it("the request: fixed URL, no redirects, the key only in the Authorization header, a fixed form", async () => {
    const or = mockOpenRouter();
    const client = openRouterClient({ apiKey: SYNTHETIC_KEY, fetchImpl: or.fetchImpl });
    const audio = Buffer.from("ID3-fake-mp3-bytes");
    const r = await client({ data: audio, index: 7 }, { language: "ko" });
    expect(r).toEqual({
      ok: true,
      segments: [
        { start: 1, end: 4, text: " 조각 0 첫 문장" },
        { start: 5, end: 9, text: " 조각 0 둘째 문장" },
      ],
    });
    const req = or.requests[0]!;
    expect(req.url).toBe(OPENROUTER_TRANSCRIBE_URL);
    expect(req.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
    expect(req.init.method).toBe("POST");
    expect(req.init.redirect).toBe("error");
    expect(req.init.headers).toEqual({ Authorization: `Bearer ${SYNTHETIC_KEY}` });
    const fields = [...req.form.entries()].map(([k, v]) => [
      k,
      typeof v === "string" ? v : `file:${(v as File).name}`,
    ]);
    expect(fields).toEqual([
      ["model", AUDIO_FALLBACK_MODEL],
      ["language", "ko"],
      ["response_format", "verbose_json"],
      ["temperature", "0"],
      ["file", "file:chunk-007.mp3"],
    ]);
    // The key is nowhere but the header: not in the URL, the fields, the file name or the audio.
    const body = Buffer.from(await new Response(req.form).arrayBuffer()).toString("latin1");
    expect(body).not.toContain(SYNTHETIC_KEY);
    expect(body).toContain("ID3-fake-mp3-bytes");
    expect(requestTexts("ko", "chunk-007.mp3").join(" ")).not.toContain(SYNTHETIC_KEY);
    // A language that is not a code, an over-large piece: refused before any request.
    expect(await client({ data: audio, index: 0 }, { language: "ko&x=1" })).toEqual({ ok: false });
    expect(
      await client({ data: Buffer.alloc(AUDIO_LIMITS.fallbackChunkBytes + 1), index: 0 }, { language: "ko" }),
    ).toEqual({
      ok: false,
    });
    expect(or.requests).toHaveLength(1);
    // Text only (no timestamps): one segment for the piece. Errors and bad JSON: a failure.
    const textOnly = openRouterClient({
      apiKey: SYNTHETIC_KEY,
      fetchImpl: (async () => Response.json({ text: " 전체 글 ", duration: 12 })) as typeof fetch,
    });
    expect(await textOnly({ data: audio, index: 0 }, { language: "ko" })).toEqual({
      ok: true,
      segments: [{ start: 0, end: 12, text: "전체 글" }],
    });
    for (const res of [
      new Response("nope", { status: 401 }),
      new Response("not json"),
      Response.json({ segments: "x" }),
    ]) {
      const c2 = openRouterClient({ apiKey: SYNTHETIC_KEY, fetchImpl: (async () => res) as typeof fetch });
      expect(await c2({ data: audio, index: 0 }, { language: "ko" })).toEqual({ ok: false });
    }
    const thrown = openRouterClient({
      apiKey: SYNTHETIC_KEY,
      fetchImpl: (async () => {
        throw new TypeError("redirect");
      }) as typeof fetch,
    });
    expect(await thrown({ data: audio, index: 0 }, { language: "ko" })).toEqual({ ok: false });
  });

  it("the admin switch: off by default, shows whether a key is set (never the key), applies at once", async () => {
    const or = mockOpenRouter();
    const t = await start({ fallback: or.fetchImpl });
    const get = await t.api(t.f.cookies.admin, "GET", "/api/admin/audio");
    expect(get.statusCode).toBe(200);
    expect(get.json()).toEqual({ fallback: false, keyConfigured: true });
    expect(get.body).not.toContain(SYNTHETIC_KEY);
    expect((await t.api(t.f.cookies.owner, "GET", "/api/admin/audio")).statusCode).toBe(403);
    expect((await t.api(t.f.cookies.owner, "PUT", "/api/admin/audio", { fallback: true })).statusCode).toBe(
      403,
    );
    expect((await t.api(t.f.cookies.admin, "PUT", "/api/admin/audio", { fallback: "yes" })).statusCode).toBe(
      400,
    );
    const on = await t.api(t.f.cookies.admin, "PUT", "/api/admin/audio", { fallback: true });
    expect(on.json()).toEqual({ fallback: true, keyConfigured: true });
    const noKey = await start();
    expect((await noKey.api(noKey.f.cookies.admin, "GET", "/api/admin/audio")).json()).toEqual({
      fallback: false,
      keyConfigured: false,
    });
  });
});

// ---- merge ----------------------------------------------------------------------------------------------------

describe("audio_transcribe: merging speaker turns and words (#173)", () => {
  it("each piece goes to the speaker it overlaps most; no overlap → the nearest turn; joined while the speaker stays", () => {
    const turns: SpeakerTurn[] = [
      { speaker: 5, start: 0, end: 10 },
      { speaker: 2, start: 10, end: 20 },
    ];
    const words: Segment[] = [
      { start: 0, end: 3, text: "가" },
      { start: 3.5, end: 6, text: "나" },
      // Mostly in speaker 2's turn.
      { start: 9, end: 14, text: "다" },
      // After every turn: nearest is speaker 2.
      { start: 25, end: 27, text: "라" },
      { start: 30, end: 31, text: "  " },
    ];
    const r = mergeTranscript(words, turns, { maxChars: 100 });
    expect(r.speakers).toBe(2);
    expect(r.segments).toEqual([
      { speaker: "speaker_1", start: 0, end: 6, text: "가 나" },
      { speaker: "speaker_2", start: 9, end: 14, text: "다" },
      { speaker: "speaker_2", start: 25, end: 27, text: "라" },
    ]);
    // Without diarization every speaker is null; a long text is never cut here (splitLong splits it later).
    const plain = mergeTranscript([{ start: 0, end: 1, text: "가".repeat(10) }], undefined, { maxChars: 4 });
    expect(plain).toEqual({
      speakers: 0,
      segments: [{ speaker: null, start: 0, end: 1, text: "가".repeat(10) }],
    });
  });

  describe("the 60 s cap on joining (#288)", () => {
    const cap = { maxChars: AUDIO_LIMITS.segmentChars, joinSeconds: AUDIO_LIMITS.joinSeconds };
    const one: SpeakerTurn[] = [{ speaker: 0, start: 0, end: 1000 }];
    const spans = (stt: Segment[], turns: SpeakerTurn[] | undefined = one) =>
      mergeTranscript(stt, turns, cap).segments.map((s) => [s.start, s.end, s.text]);

    it("one voice for 180 s: a new line before 60 s is passed, nothing lost; without the option one line as before", () => {
      const said = sentences(40, 4.5);
      const r = mergeTranscript(said, one, cap);
      expect(r.segments.map((s) => s.start)).toEqual([0, 58.5, 117, 175.5]);
      expect(r.segments.every((s) => s.speaker === "speaker_1" && s.end - s.start <= 60)).toBe(true);
      expect(r.segments.map((s) => s.text).join(" ")).toBe(said.map((s) => s.text).join(" "));
      expect(mergeTranscript(said, one, { maxChars: cap.maxChars }).segments).toHaveLength(1);
      // No diarization: the same cap.
      expect(mergeTranscript(said, undefined, cap).segments.map((s) => s.start)).toEqual([
        0, 58.5, 117, 175.5,
      ]);
    });

    it("59.9 and 60.0 s are joined, 60.1 s is not — from the line's own start, whatever the binary rounding", () => {
      for (const at of [0, 0.7, 4.01, 4.12, 128.6]) {
        const pair = (length: number): Segment[] => [
          { start: at, end: at + 30, text: "가" },
          { start: at + 30.5, end: Number((at + length).toFixed(2)), text: "나" },
        ];
        expect(spans(pair(59.9)), `${at}`).toHaveLength(1);
        expect(spans(pair(60)), `${at}`).toHaveLength(1);
        expect(spans(pair(60.1)), `${at}`).toHaveLength(2);
      }
    });

    it("one sentence over 60 s stays whole; the next one starts its own line", () => {
      expect(
        spans([
          { start: 0, end: 3, text: "앞" },
          { start: 3.5, end: 95, text: "아주 긴 한 문장" },
          { start: 95.5, end: 97, text: "뒤" },
          { start: 97.5, end: 99, text: "끝" },
        ]),
      ).toEqual([
        [0, 3, "앞"],
        [3.5, 95, "아주 긴 한 문장"],
        [95.5, 99, "뒤 끝"],
      ]);
    });

    it("a change of speaker starts the 60 s anew", () => {
      const turns: SpeakerTurn[] = [
        { speaker: 0, start: 0, end: 40 },
        { speaker: 1, start: 40, end: 200 },
      ];
      const stt: Segment[] = [
        { start: 0, end: 39, text: "가" },
        { start: 40, end: 70, text: "나" },
        { start: 71, end: 99, text: "다" },
        { start: 99.5, end: 101, text: "라" },
      ];
      expect(mergeTranscript(stt, turns, cap).segments).toEqual([
        { speaker: "speaker_1", start: 0, end: 39, text: "가" },
        { speaker: "speaker_2", start: 40, end: 99, text: "나 다" },
        { speaker: "speaker_2", start: 99.5, end: 101, text: "라" },
      ]);
    });

    it("sentences without a usable time (NaN, an end before the start, all zero) go as they do without the cap", () => {
      // The line counts are today's, written before the cap.
      const cases: [number, Segment[]][] = [
        [
          2,
          [
            { start: 0, end: 5, text: "가" },
            { start: 6, end: NaN, text: "나" },
            { start: 7, end: 8, text: "다" },
          ],
        ],
        [
          2,
          [
            { start: NaN, end: NaN, text: "가" },
            { start: NaN, end: NaN, text: "나" },
          ],
        ],
        [
          1,
          [
            { start: 10, end: 9.5, text: "가" },
            { start: 11, end: 2, text: "나" },
          ],
        ],
        [1, Array.from({ length: 50 }, (_, i) => ({ start: 0, end: 0, text: `${i}` }))],
      ];
      for (const [lines, stt] of cases) {
        const plain = mergeTranscript(stt, one, { maxChars: cap.maxChars });
        expect(plain.segments).toHaveLength(lines);
        expect(mergeTranscript(stt, one, cap)).toEqual(plain);
        expect(plain.segments.map((s) => s.text).join(" ")).toBe(stt.map((s) => s.text).join(" "));
      }
    });
  });

  it("splitLong splits long segments at spaces with shared-out times — no character lost", () => {
    const words = Array.from({ length: 30 }, (_, i) => `단어${i}`).join(" ");
    const parts = splitLong([{ speaker: "speaker_1", start: 0, end: 60, text: words }], 40);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(Array.from(p.text).length).toBeLessThanOrEqual(40);
    expect(parts.map((p) => p.text).join("")).toBe(words);
    expect(parts[0]!.start).toBe(0);
    expect(parts.at(-1)!.end).toBe(60);
    for (let i = 1; i < parts.length; i++) expect(parts[i]!.start).toBeCloseTo(parts[i - 1]!.end, 0);
    // No space at all: hard split by characters, still whole.
    const solid = splitLong([{ speaker: null, start: 0, end: 1, text: "가".repeat(10) }], 4);
    expect(solid.map((p) => p.text)).toEqual(["가가가가", "가가가가", "가가"]);
  });

  it("splitLong keeps every whitespace character — a full-width space, repeated spaces at the boundary (review 2)", () => {
    const max = AUDIO_LIMITS.segmentChars;
    for (const text of [
      `${"가".repeat(max - 1)}\u3000${"나".repeat(10)}`,
      `${"가".repeat(max - 2)}   ${"나".repeat(10)}`,
      `  ${"가".repeat(max + 5)}  `,
      `${"가 ".repeat(max)}\t\n끝`,
    ]) {
      const parts = splitLong([{ speaker: null, start: 0, end: 10, text }], max);
      expect(parts.map((p) => p.text).join("")).toBe(text);
      for (const p of parts) expect(Array.from(p.text).length).toBeLessThanOrEqual(max);
    }
    // The full-width space ends the first piece (it is a separator), and stays with it.
    const fw = splitLong(
      [{ speaker: null, start: 0, end: 10, text: `${"가".repeat(max - 1)}\u3000${"나".repeat(10)}` }],
      max,
    );
    expect(fw.map((p) => Array.from(p.text).length)).toEqual([max, 10]);
    expect(fw[0]!.text.endsWith("\u3000")).toBe(true);
  });

  it("splitLong is linear: 8× the text without spaces is ~8× the work, not 64× (review 2, #213)", () => {
    // Counted, not timed (#213: a time ratio failed under a full run's load). Every regex test, slice and join is
    // counted at its length (`meterWork`); without a space each window is searched back to its start, so this is
    // the worst case. Linear: 8×; a search back to the text's start, or the rest copied each window: 50× and more.
    const max = AUDIO_LIMITS.segmentChars;
    const work = (n: number) => {
      const seg = [{ speaker: null, start: 0, end: 1, text: "가".repeat(n) }];
      let parts: ReturnType<typeof splitLong> = [];
      const w = meterWork(() => {
        parts = splitLong(seg, max);
      });
      expect(parts.length).toBe(Math.ceil(n / max));
      expect(parts.map((p) => p.text).join("")).toBe(seg[0]!.text);
      return w;
    };
    const n = 10 * max;
    const small = work(n);
    const big = work(8 * n);
    expect(small, "the meter saw the search").toBeGreaterThanOrEqual(n);
    expect(big / small, `${small} → ${big}`).toBeLessThan(10);
  });

  it("maxSpeakers folds the rarest voices into the nearest kept speaker", () => {
    const turns: SpeakerTurn[] = [
      { speaker: 0, start: 0, end: 30 },
      { speaker: 1, start: 30, end: 60 },
      // A short laugh channel next to speaker 1.
      { speaker: 2, start: 61, end: 62 },
      { speaker: 0, start: 100, end: 130 },
    ];
    expect(capSpeakers(turns, 2).map((t) => t.speaker)).toEqual([0, 1, 1, 0]);
    expect(capSpeakers(turns, 3)).toEqual(turns);
    const r = mergeTranscript([{ start: 61, end: 62, text: "하하" }], turns, {
      maxSpeakers: 2,
      maxChars: 100,
    });
    expect(r.segments[0]!.speaker).toBe("speaker_1");
  });

  it("the markdown transcript and the clock", () => {
    expect(clock(3725.9)).toBe("01:02:05");
    const md = transcriptMarkdown(
      "회의\n제목",
      [{ speaker: "speaker_1", start: 65, end: 70, text: "줄\n바꿈" }],
      { durationSeconds: 70, speakers: 1, external: true, notice: AUDIO_EXTERNAL_NOTICE },
    );
    expect(md).toBe(
      [
        "# 회의 제목 — 대본",
        "",
        "- 길이: 00:01:10",
        "- 화자: 1명 (자동 구분 — 이름은 추정)",
        `- ${AUDIO_EXTERNAL_NOTICE}`,
        "",
        "**[00:01:05] speaker_1:** 줄 바꿈",
        "",
      ].join("\n"),
    );
  });
});

// ---- programs, profiles and the install ---------------------------------------------------------------------

describe("audio_transcribe: sandbox profiles and the install (#173)", () => {
  const work = "/data/audio-scratch/11111111-1111-4111-8111-111111111111";

  it("ffmpeg reads only the input folder, writes only out/; no network, no flags, its program folders", () => {
    const o = convertOptions({ env: FAKE_ENV, workdir: work, input: `${work}/in/input.m4a` });
    expect(o.command).toBe(FAKE_ENV.ffmpeg.exe);
    expect(o.read).toEqual([`${work}/in`]);
    expect(o.write).toEqual([`${work}/out`]);
    expect(o.trusted).toEqual(FAKE_ENV.ffmpeg.trusted);
    expect(o.network).toBe("none");
    expect(o.noFlagChanges).toBe(true);
    expect(o.gpu).toBeUndefined();
    expect(o.env).toEqual({ HOME: `${work}/out`, LANG: "en_US.UTF-8" });
    // First audio track only, 16 kHz mono PCM, capped at the longest recording + 1 s.
    expect(o.args.join(" ")).toContain(
      `-map 0:a:0 -vn -sn -dn -ac 1 -ar 16000 -c:a pcm_s16le -t ${AUDIO_LIMITS.maxSeconds + 1}`,
    );
    const ch = chunkOptions({ env: FAKE_ENV, workdir: work, wav: `${work}/out/audio.wav` });
    expect(ch.read).toEqual([`${work}/out`]);
    expect(ch.write).toEqual([`${work}/chunks`]);
    expect(ch.args.join(" ")).toContain(
      `-b:a 64k -f segment -segment_time ${AUDIO_LIMITS.fallbackChunkSeconds}`,
    );
  });

  it("python reads only the WAV folder and its program folders, writes only py/, Metal only, offline, no secret", () => {
    const job = {
      env: FAKE_ENV,
      workdir: work,
      wav: `${work}/out/audio.wav`,
      language: "ko",
      threshold: 0.85,
    };
    const o = modelsOptions(job, "diarize");
    expect(o.args).toEqual(["-I", "-S", "-B", path.join(AUDIO_DIR, "transcribe.py")]);
    expect(o.read).toEqual([`${work}/out`]);
    expect(o.write).toEqual([`${work}/py`]);
    expect(o.trusted).toEqual([
      "/opt/py",
      AUDIO_DIR,
      FAKE_ENV.packages,
      FAKE_ENV.models.stt,
      FAKE_ENV.models.diarizer,
    ]);
    expect(o.network).toBe("none");
    expect(o.gpu).toBe(true);
    expect(o.env).toEqual(modelsEnvVars(work));
    expect(o.env).toMatchObject({ HF_HUB_OFFLINE: "1", TRANSFORMERS_OFFLINE: "1", HOME: `${work}/py` });
    expect(Object.keys(o.env).sort()).toEqual(
      [
        "HF_HOME",
        "HF_HUB_DISABLE_TELEMETRY",
        "HF_HUB_OFFLINE",
        "HOME",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "TOKENIZERS_PARALLELISM",
        "TRANSFORMERS_OFFLINE",
      ].sort(),
    );
    expect(JSON.parse(o.stdin!)).toMatchObject({
      diarize: true,
      stt: false,
      threshold: 0.85,
      language: "ko",
    });
    expect(JSON.parse(modelsOptions(job, "transcribe").stdin!)).toMatchObject({ diarize: false, stt: true });
    // #465: a job that names no shortest voice (speaker labels, file transcription) keeps the default; one may ask.
    const shortest = (o2: object) =>
      JSON.parse(modelsOptions({ ...job, ...o2 }, "diarize").stdin!).minDuration as number;
    expect([shortest({}), shortest({ minDuration: 0.1 })]).toEqual([AUDIO_LIMITS.minDurationSeconds, 0.1]);
    expect(o.timeoutMs).toBe(AUDIO_LIMITS.transcribeTimeoutMs);
    expect(o.maxRssBytes).toBe(AUDIO_LIMITS.transcribeMemoryBytes);
  });

  it("gpu adds exactly the two IOKit user clients Metal needs — nothing without it", () => {
    const base = { command: "/bin/echo", read: [], write: [] };
    const without = buildProfile(base);
    const withGpu = buildProfile({ ...base, gpu: true });
    expect(without).not.toContain("iokit");
    expect(withGpu.split("\n").filter((l) => l.includes("iokit"))).toEqual([
      '(allow iokit-open (iokit-user-client-class "AGXDeviceUserClient") (iokit-user-client-class "IOSurfaceRootUserClient"))',
    ]);
    expect(withGpu).not.toContain("network");
    expect(withGpu).not.toContain("mach-lookup");
  });

  it("the python report: stages, limits, garbage", () => {
    const res = (o: object) =>
      ({ code: 0, signal: null, stdout: "", stderr: "", killed: null, ...o }) as never;
    expect(modelsReport(res({ killed: "timeout" }))).toBe("audio_timeout");
    expect(modelsReport(res({ killed: "memory" }))).toBe("audio_memory_limit");
    expect(modelsReport(res({ code: 1 }))).toBe("audio_failed");
    expect(modelsReport(res({ stdout: "nope" }))).toBe("audio_failed");
    expect(
      modelsReport(
        res({ stdout: JSON.stringify({ diarization: null, stt: { ok: false, error: "MemoryError" } }) }),
      ),
    ).toEqual({ diarization: null, stt: { ok: false, error: "MemoryError" } });
  });

  it("the WAV length comes from its data chunk (LIST before it), and only from 16 kHz mono 16-bit", () => {
    const dir = tmp();
    const wav = (rate: number, channels: number, dataBytes: number, list = false) => {
      const fmt = Buffer.alloc(24);
      fmt.write("fmt ", 0, "latin1");
      fmt.writeUInt32LE(16, 4);
      fmt.writeUInt16LE(1, 8);
      fmt.writeUInt16LE(channels, 10);
      fmt.writeUInt32LE(rate, 12);
      fmt.writeUInt32LE(rate * 2 * channels, 16);
      fmt.writeUInt16LE(2 * channels, 20);
      fmt.writeUInt16LE(16, 22);
      const l = list
        ? Buffer.concat([Buffer.from("LIST", "latin1"), Buffer.from([4, 0, 0, 0]), Buffer.from("INFO")])
        : Buffer.alloc(0);
      const dh = Buffer.alloc(8);
      dh.write("data", 0, "latin1");
      dh.writeUInt32LE(dataBytes, 4);
      const body = Buffer.concat([Buffer.from("WAVE", "latin1"), fmt, l, dh, Buffer.alloc(dataBytes)]);
      const riff = Buffer.alloc(8);
      riff.write("RIFF", 0, "latin1");
      riff.writeUInt32LE(body.length, 4);
      const p = path.join(dir, crypto.randomUUID());
      fs.writeFileSync(p, Buffer.concat([riff, body]));
      return p;
    };
    expect(wavSeconds(wav(16000, 1, 64000))).toBe(2);
    expect(wavSeconds(wav(16000, 1, 32000, true))).toBe(1);
    expect(wavSeconds(wav(44100, 1, 32000))).toBeUndefined();
    expect(wavSeconds(wav(16000, 2, 32000))).toBeUndefined();
    const junk = path.join(dir, "junk");
    fs.writeFileSync(junk, "not a wav at all");
    expect(wavSeconds(junk)).toBeUndefined();
  });

  it("the lock pins every package with hashes; the models are pinned to a commit with sizes and SHA-256", () => {
    const lock = fs.readFileSync(AUDIO_LOCK, "utf8");
    const pins = lock.split("\n").filter((l) => /^[a-z0-9]/i.test(l));
    expect(pins.length).toBeGreaterThan(10);
    for (const p of pins) expect(p, p).toMatch(/^[a-z0-9._-]+==[0-9][^ ]* \\$/i);
    expect(lock).toContain("mlx-audio==0.6.4");
    expect(lock).toContain("--exclude-newer 2026-11-03");
    expect((lock.match(/--hash=sha256:[0-9a-f]{64}/g) ?? []).length).toBeGreaterThanOrEqual(pins.length);
    const m = modelManifest();
    expect(m.models.map((x) => x.key).sort()).toEqual(["diarizer", "stt"]);
    expect(m.models.find((x) => x.key === "diarizer")!.repo).toBe("mlx-community/Nemotron-3-Diarization");
    for (const x of m.models)
      expect(
        x.files.some((f) => f.name.endsWith(".safetensors")),
        x.repo,
      ).toBe(true);
  });

  it("the model install checks every file's size and hash; a mismatch installs nothing", async () => {
    const data = tmp();
    const blob = Buffer.from("weights");
    const manifest = {
      models: [
        {
          key: "stt" as const,
          repo: "a/b",
          revision: "0".repeat(40),
          files: [
            {
              name: "w.safetensors",
              bytes: blob.length,
              sha256: crypto.createHash("sha256").update(blob).digest("hex"),
            },
          ],
        },
        {
          key: "diarizer" as const,
          repo: "c/d",
          revision: "1".repeat(40),
          files: [
            { name: "config.json", bytes: 2, sha256: crypto.createHash("sha256").update("{}").digest("hex") },
          ],
        },
      ],
    };
    const urls: string[] = [];
    const serve = (bodies: Record<string, Buffer | string>) =>
      (async (u: string | URL | Request, init?: RequestInit) => {
        urls.push(String(u));
        // No credential goes with a model download (public repos).
        expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/authorization|token/i);
        const name = String(u).split("/").pop()!;
        return new Response(bodies[name] as BodyInit);
      }) as typeof fetch;
    await expect(
      installAudioModels(data, {
        manifest,
        fetchImpl: serve({ "w.safetensors": "weightz", "config.json": "{}" }),
      }),
    ).rejects.toThrow(/differs/);
    expect(fs.readdirSync(path.join(data, "audio-models"))).toEqual([]);
    const dir = await installAudioModels(data, {
      manifest,
      fetchImpl: serve({ "w.safetensors": blob, "config.json": "{}" }),
    });
    expect(dir).toBe(modelsDir(data));
    expect(fs.readFileSync(path.join(dir, "stt", "w.safetensors"), "utf8")).toBe("weights");
    expect(fs.statSync(path.join(dir, "stt", "w.safetensors")).mode & 0o222).toBe(0);
    expect(urls).toContain(modelFileUrl("a/b", "0".repeat(40), "w.safetensors"));
    expect(urls[0]).toMatch(/^https:\/\/huggingface\.co\/a\/b\/resolve\/0{40}\/w\.safetensors$/);
    fs.chmodSync(dir, 0o755);
    for (const k of ["stt", "diarizer"]) fs.chmodSync(path.join(dir, k), 0o755);
  });

  it("the pip install sees only a fixed environment: no secret, no admin HOME or pip config, no cache (review 1)", () => {
    const data = tmp();
    const root = path.join(tmp(), "py");
    const exe = path.join(root, "bin", "python3.12");
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.mkdirSync(path.join(root, "lib", "python3.12"), { recursive: true });
    const dump = path.join(tmp(), "env.json");
    // A fake interpreter: records its environment and arguments, then fails (nothing installed).
    fs.writeFileSync(
      exe,
      `#!/bin/sh
/usr/bin/env > "${dump}.env"
echo "$@" > "${dump}.args"
exit 3
`,
      { mode: 0o755 },
    );
    const saved = { ...process.env };
    // Started from a folder under the home folder (as on a CI runner, where the checkout is under $HOME): the
    // install must not let that path through (a shell's PWD).
    const here = process.cwd();
    const homeCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), ".agentlee-audio-cwd-")));
    closers.push(() => fs.rmSync(homeCwd, { recursive: true, force: true }));
    process.chdir(homeCwd);
    process.env.OPENROUTER_API_KEY = SYNTHETIC_KEY;
    process.env.PIP_CONFIG_FILE = "/Users/admin/.config/pip/pip.conf";
    process.env.PIP_INDEX_URL = "https://evil.example/simple";
    try {
      expect(() => installAudioPackages({ exe, root }, data)).toThrow(/pip exited with 3/);
    } finally {
      process.env = saved;
      process.chdir(here);
    }
    const env = fs.readFileSync(`${dump}.env`, "utf8");
    // Exactly the fixed variables, plus what /bin/sh itself sets (PWD, SHLVL, `_`, OLDPWD). Names only in messages.
    const names = env
      .split("\n")
      .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l))
      .map((l) => l.slice(0, l.indexOf("=")))
      .sort();
    const shell = new Set(["PWD", "SHLVL", "_", "OLDPWD"]);
    expect(names.filter((n) => !shell.has(n))).toEqual(Object.keys(pipEnv("/h")).sort());
    const pwd = /^PWD=(.*)$/m.exec(env)?.[1];
    if (pwd !== undefined) expect(pwd.startsWith(path.join(data, "audio-packages", ".home-"))).toBe(true);
    expect(env).not.toContain(homeCwd);
    expect(env).not.toContain(SYNTHETIC_KEY);
    expect(env).not.toContain("PIP_INDEX_URL");
    expect(env).not.toContain(os.homedir());
    expect(env).toContain("PIP_CONFIG_FILE=/dev/null");
    expect(env).toContain("PIP_NO_INPUT=1");
    const home = /^HOME=(.*)$/m.exec(env)![1]!;
    expect(home.startsWith(path.join(data, "audio-packages"))).toBe(true);
    expect(/^TMPDIR=(.*)$/m.exec(env)![1]!.startsWith(home)).toBe(true);
    const args = fs.readFileSync(`${dump}.args`, "utf8");
    for (const a of ["--isolated", "--no-cache-dir", "--require-hashes", "--no-deps", "--only-binary=:all:"])
      expect(args).toContain(a);
    // Nothing is left: no half install, no install home.
    expect(fs.readdirSync(path.join(data, "audio-packages"))).toEqual([]);
    expect(pipEnv("/h")).toEqual({
      PATH: "/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      HOME: "/h",
      TMPDIR: "/h/tmp",
      PIP_CONFIG_FILE: "/dev/null",
      PIP_NO_INPUT: "1",
      PIP_NO_CACHE_DIR: "1",
      PIP_DISABLE_PIP_VERSION_CHECK: "1",
      PYTHONNOUSERSITE: "1",
    });
  });

  it("ffmpeg's program folders: Homebrew's Cellar and opt; refuses a relative path and a folder holding DATA_DIR", () => {
    expect(ffmpegOf("ffmpeg", "/data")).toMatchObject({ ok: false });
    expect(ffmpegOf("/nope/ffmpeg", "/data")).toMatchObject({ ok: false });
    const dir = tmp();
    const exe = path.join(dir, "bin", "ffmpeg");
    fs.mkdirSync(path.dirname(exe));
    fs.writeFileSync(exe, "#!/bin/sh\n", { mode: 0o755 });
    expect(ffmpegOf(exe, path.join(dir, "bin", "data"))).toEqual({
      ok: false,
      reason: "ffmpeg's folder is too broad",
    });
    expect(ffmpegOf(exe, path.join(dir, "data"))).toEqual({
      ok: true,
      ffmpeg: { exe, trusted: [path.dirname(exe)] },
    });
    if (fs.existsSync("/opt/homebrew/bin/ffmpeg")) {
      const r = ffmpegOf(undefined, "/data");
      expect(r).toMatchObject({
        ok: true,
        ffmpeg: { trusted: ["/opt/homebrew/Cellar", "/opt/homebrew/opt"] },
      });
    }
  });

  it("Codex gets a longer MCP tool timeout only when the run has audio_transcribe", () => {
    const mcp = { url: "http://127.0.0.1:45678/mcp", token: "t" };
    const without = codexRunConfig({ model: "m", mcp, tools: ["echo_time"] }).join("\n");
    const withAudio = codexRunConfig({ model: "m", mcp, tools: ["echo_time", "audio_transcribe"] }).join(
      "\n",
    );
    expect(without).not.toContain("tool_timeout_sec");
    expect(withAudio).toContain(
      `required = true, tool_timeout_sec = ${AUDIO_LIMITS.callTimeoutMs / 1000 + 60} }`,
    );
  });
});

// ---- the real ffmpeg in its sandbox (macOS with ffmpeg) -------------------------------------------------------

function findPython(): string | undefined {
  const r = spawnSync("uv", ["python", "find", "3.12"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

const realFfmpeg =
  process.platform === "darwin" ? ffmpegOf(process.env.TEST_AUDIO_FFMPEG, "/nonexistent-data") : undefined;
const ffmpegIt = realFfmpeg?.ok ? it : it.skip;

/** A 16-bit PCM WAV tone (44.1 kHz stereo — so the conversion has work to do). */
function toneWav(seconds: number): Buffer {
  const rate = 44100;
  const n = seconds * rate;
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 3000);
    data.writeInt16LE(v, i * 4);
    data.writeInt16LE(v, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "latin1");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8, "latin1");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "latin1");
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

describe("audio_transcribe: the real ffmpeg in its sandbox (macOS, #173)", () => {
  ffmpegIt(
    "converts to 16 kHz mono WAV and cuts MP3 pieces; cannot read outside in/; garbage is audio_decode_failed",
    async () => {
      const env: AudioEnv = { ...FAKE_ENV, ffmpeg: (realFfmpeg as { ffmpeg: AudioEnv["ffmpeg"] }).ffmpeg };
      const data = tmp();
      const runner = sandboxedAudioRunner();
      const workdir = makeAudioWorkdir(data);
      const input = path.join(workdir, "in", "input.wav");
      fs.writeFileSync(input, toneWav(3));
      const c = await runner.convert({ env, workdir, input });
      expect(c).toMatchObject({ ok: true });
      expect((c as { seconds: number }).seconds).toBeCloseTo(3, 1);
      const ch = await runner.chunks({ env, workdir, wav: (c as { wav: string }).wav });
      expect(ch).toMatchObject({ ok: true, chunks: [{ start: 0 }] });
      expect(fs.statSync((ch as { chunks: { file: string }[] }).chunks[0]!.file).size).toBeGreaterThan(1000);
      // A file outside the call's in/ folder (another conversation's upload): the kernel refuses the read.
      const outside = path.join(data, "secret.wav");
      fs.writeFileSync(outside, toneWav(1));
      const w2 = makeAudioWorkdir(data);
      expect(await runner.convert({ env, workdir: w2, input: outside })).toEqual({
        ok: false,
        code: "audio_decode_failed",
      });
      const w3 = makeAudioWorkdir(data);
      fs.writeFileSync(path.join(w3, "in", "input.m4a"), crypto.randomBytes(4096));
      expect(await runner.convert({ env, workdir: w3, input: path.join(w3, "in", "input.m4a") })).toEqual({
        ok: false,
        code: "audio_decode_failed",
      });
    },
  );
});

// ---- the real models (manual: AUDIO_LIVE=1) -------------------------------------------------------------------

/**
 * `AUDIO_LIVE=1 AUDIO_LIVE_DATA_DIR=<a DATA_DIR where pnpm audio:install ran> SKILL_PYTHON=<standalone 3.12>`:
 * two synthetic voices (`say`) through the real sandboxed ffmpeg, Nemotron and Whisper (Metal inside the sandbox).
 * Never in CI; never the network (the fallback is not involved).
 */
const live = process.env.AUDIO_LIVE === "1" && process.platform === "darwin" ? it : it.skip;
describe("audio_transcribe: live models (AUDIO_LIVE=1, #173)", () => {
  live(
    "two voices → two speakers with their words",
    async () => {
      const data = process.env.AUDIO_LIVE_DATA_DIR!;
      const st = audioState(process.env.SKILL_PYTHON, data, process.env.AUDIO_FFMPEG);
      expect(st.state).toBe("available");
      const env = (st as { env: AudioEnv }).env;
      const dir = tmp();
      const say = (voice: string, text: string, out: string) =>
        expect(spawnSync("/usr/bin/say", ["-v", voice, "-o", path.join(dir, out), text]).status).toBe(0);
      say("Yuna", "안녕하세요. 저는 사회자 유나입니다. 오늘은 날씨 이야기를 해 보겠습니다.", "a.aiff");
      say(
        "Rocko (한국어(한국))",
        "네, 반갑습니다. 저는 기상 전문가입니다. 내일은 비가 많이 올 예정입니다.",
        "b.aiff",
      );
      say("Yuna", "그렇군요. 우산을 꼭 챙기셔야겠네요.", "c.aiff");
      const workdir = makeAudioWorkdir(data);
      try {
        const input = path.join(workdir, "in", "input.m4a");
        const ff = spawnSync(env.ffmpeg.exe, [
          ...["-loglevel", "error", "-y"],
          ...["-i", path.join(dir, "a.aiff"), "-i", path.join(dir, "b.aiff"), "-i", path.join(dir, "c.aiff")],
          ...["-filter_complex", "[0][1][2]concat=n=3:v=0:a=1", "-ac", "1", input],
        ]);
        expect(ff.status).toBe(0);
        const runner = sandboxedAudioRunner();
        const c = await runner.convert({ env, workdir, input });
        expect(c.ok).toBe(true);
        const job = { env, workdir, wav: (c as { wav: string }).wav, language: "ko", threshold: 0.85 };
        const d = await runner.diarize(job);
        const w = await runner.transcribe(job);
        expect(d.ok && w.ok).toBe(true);
        const merged = mergeTranscript(
          (w as { segments: Segment[] }).segments,
          (d as { turns: SpeakerTurn[] }).turns,
          {
            maxChars: 2000,
          },
        );
        expect(merged.speakers).toBe(2);
        expect(merged.segments.map((s) => s.speaker)).toEqual(["speaker_1", "speaker_2", "speaker_1"]);
        expect(merged.segments[1]!.text).toContain("기상 전문가");
      } finally {
        fs.rmSync(workdir, { recursive: true, force: true });
      }
    },
    600_000,
  );
});
