import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CSRF_HEADER,
  MEETING_LIMITS,
  MEETING_SESSION_HEADER,
  MEETING_SHA_HEADER,
  type CreateMeetingResponse,
  type MeetingsState,
  type MeetingTranscript,
  type MeetingView,
  type Run,
  type UploadedFile,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import type { AudioEnv, AudioState } from "../src/audio/packages.js";
import { workFolders, type AudioRunner, type Segment } from "../src/audio/runner.js";
import { AudioFallbackSwitch, AudioTranscriber } from "../src/audio/service.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, type Db } from "../src/db/client.js";
import { meetingPieces, meetings } from "../src/db/schema.js";
import { placeSegments, quietestCut, readWavPcm, wavOf, RATE } from "../src/meetings/pcm.js";
import { emptySpeakers, speakerOf, stitchWindow, type Turn } from "../src/meetings/speakers.js";
import { isWebm, type MeetingLimits } from "../src/meetings/service.js";
import { fixtureMeetingRunner } from "../src/meetings/fixture.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily, PW, shareWithShared, type Family } from "./helpers/permission-matrix.js";

vi.setConfig({ testTimeout: 60_000 });

/**
 * 회의록 모드 (#273 stage ②): receiving a meeting's pieces and transcribing them. The runner is scripted — never
 * ffmpeg, Whisper, Nemotron or any outside API. A test piece is a WebM header followed by raw PCM whose samples are
 * runs of constant values (0 is silence): the scripted "ffmpeg" hands those samples back as the WAV, the scripted
 * "Whisper" answers one segment per run of one value (its text from the test), the scripted "Nemotron" one speaker
 * per value — so the cut, the carry, the times and the speakers can be checked exactly.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-meeting-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function logCapture() {
  const raw: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      raw.push(String(chunk));
      cb();
    },
  });
  return { raw, stream };
}

const FAKE_ENV: AudioEnv = {
  runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" },
  packages: "/data/audio-packages/p",
  models: { stt: "/data/audio-models/m/stt", diarizer: "/data/audio-models/m/diarizer" },
  ffmpeg: { exe: "/opt/homebrew/Cellar/ffmpeg/8/bin/ffmpeg", trusted: ["/opt/homebrew/Cellar"] },
};
const AVAILABLE = (): AudioState => ({ state: "available", env: FAKE_ENV });

/** WebM's EBML header with the `webm` doc type, padded to 64 bytes (what the upload checks). */
const WEBM_HEAD = (() => {
  const b = Buffer.alloc(64);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84]).copy(b);
  b.write("webm", 12, "latin1");
  return b;
})();

/** PCM of runs `[value, ms]` (value 0: silence). */
function pcmOf(runs: [number, number][]): Buffer {
  const parts = runs.map(([v, ms]) => {
    const n = Math.round((ms * RATE) / 1000);
    const b = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) b.writeInt16LE(v, i * 2);
    return b;
  });
  return Buffer.concat(parts);
}
const piece = (runs: [number, number][]) => Buffer.concat([WEBM_HEAD, pcmOf(runs)]);

/** Runs of one value in PCM, 10 ms frames: `{value, start, end}` in seconds. */
function runsOf(pcm: Buffer): { v: number; start: number; end: number }[] {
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

type Script = {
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
};
type Calls = {
  convert: number;
  transcribe: { seconds: number; values: number[] }[];
  diarize: { seconds: number }[];
  aborted: number;
};

function scripted(s: Script = {}) {
  const calls: Calls = { convert: 0, transcribe: [], diarize: [], aborted: 0 };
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
    async diarize(job) {
      const pcm = readWavPcm(job.wav)!;
      calls.diarize.push({ seconds: pcm.length / 32000 });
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

type Opts = {
  script?: Script;
  runner?: AudioRunner;
  state?: () => AudioState;
  on?: boolean;
  db?: Db;
  dataDir?: string;
  publicLinks?: boolean;
  free?: number;
  /** The accounts of an earlier app on the same database: signed in again. */
  family?: Family;
  limits?: Partial<MeetingLimits>;
};

async function signInAgain(app: Awaited<ReturnType<typeof buildApp>>, f: Family): Promise<Family> {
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

async function start(o: Opts = {}) {
  const dataDir = o.dataDir ?? path.join(tmp(), "data");
  const log = logCapture();
  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime({ runTools: true }));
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
      meetings: {
        runner: s.runner,
        state: o.state ?? AVAILABLE,
        start: true,
        now: () => clock.t,
        freeBytes: () => o.free ?? 100 * 1024 ** 3,
        // Driven by hand (`idle`): no timer fires on its own.
        limits: { tickMs: 3_600_000, ...o.limits },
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
  const segments = async (id: string) => (await transcript(id)).pieces.flatMap((p) => p.segments);
  const idle = () => app.meetings!.idle();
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
    clock,
    dataDir,
    calls: s.calls!,
    log: log.raw,
  };
}

/** 30 s of value `v`, with a quiet 400 ms ending 1 s before the end (where the cut goes). */
const SPEECH = (v: number, tail = v + 1): [number, number][] => [
  [v, 28_600],
  [0, 400],
  [tail, 1_000],
];

describe("pure parts", () => {
  it("the quietest 200 ms of the last 3 s is the cut; too short a piece is not cut", () => {
    const pcm = pcmOf([
      [500, 27_000],
      [300, 1_000],
      [0, 400],
      [300, 1_600],
    ]);
    // The silent stretch is 28.0–28.4 s; the earliest quietest window is 28.0–28.2 → its middle.
    expect(quietestCut(pcm, { lookMs: 3000, windowMs: 200 })).toBe(28_100);
    expect(quietestCut(pcmOf([[500, 3_300]]), { lookMs: 3000, windowMs: 200 })).toBe(400);
    expect(quietestCut(pcmOf([[500, 2_000]]), { lookMs: 3000, windowMs: 200 })).toBeUndefined();
  });

  it("segment times: shifted to the meeting, cut at the unit's end, dropped past it", () => {
    expect(
      placeSegments(
        [
          { start: 0, end: 2.5, text: " 안녕 " },
          { start: 2.5, end: 9, text: "넘침" },
          { start: 10, end: 12, text: "없는 말" },
          { start: 3, end: 3, text: "빈 구간" },
          { start: 4, end: 5, text: "   " },
        ],
        60_000,
        8_000,
      ),
    ).toEqual([
      { start: 60_000, end: 62_500, text: "안녕" },
      { start: 62_500, end: 68_000, text: "넘침" },
    ]);
  });

  it("speaker numbers carry over the shared stretch; a new voice gets a new number; old labels stay", () => {
    let st = emptySpeakers();
    // Window 1 (0–30 s): two voices, the diarizer's 0 and 1.
    st = stitchWindow(
      st,
      [
        { speaker: 0, start: 0, end: 14_000 },
        { speaker: 1, start: 15_000, end: 30_000 },
      ],
      0,
      30_000,
    );
    expect(st.next).toBe(2);
    // Window 2 (0–60 s): the diarizer numbers them the other way round, and a third voice comes in.
    const w2: Turn[] = [
      { speaker: 1, start: 0, end: 14_000 },
      { speaker: 0, start: 15_000, end: 40_000 },
      { speaker: 2, start: 41_000, end: 60_000 },
    ];
    st = stitchWindow(st, w2, 0, 60_000);
    expect(st.next).toBe(3);
    expect(speakerOf(st.turns, 0, 10_000)).toBe(0);
    expect(speakerOf(st.turns, 31_000, 39_000)).toBe(1);
    expect(speakerOf(st.turns, 42_000, 59_000)).toBe(2);
    expect(st.until).toBe(60_000);
    // A window with too little shared speech maps nothing: new numbers only for the new stretch.
    st = stitchWindow(st, [{ speaker: 0, start: 59_950, end: 90_000 }], 59_900, 90_000);
    expect(speakerOf(st.turns, 61_000, 89_000)).toBe(3);
    expect(speakerOf(st.turns, 0, 10_000)).toBe(0);
    expect(speakerOf([], 0, 1)).toBeNull();
  });

  it("a WebM header is told from other bytes", () => {
    expect(isWebm(WEBM_HEAD)).toBe(true);
    expect(isWebm(Buffer.from("ID3\u0003 not webm at all, an mp3 header".padEnd(64)))).toBe(false);
    const matroska = Buffer.from(WEBM_HEAD);
    matroska.write("mkv!", 12, "latin1");
    expect(isWebm(matroska)).toBe(false);
  });

  it("the e2e runner makes a tone with a quiet stretch near its end", async () => {
    const dir = tmp();
    fs.mkdirSync(path.join(dir, "out"));
    const r = fixtureMeetingRunner(4);
    const c = await r.convert({ env: FAKE_ENV, workdir: dir, input: "x" });
    expect(c.ok && c.seconds).toBe(4);
    const pcm = readWavPcm(path.join(dir, "out", "audio.wav"))!;
    expect(quietestCut(pcm, { lookMs: 3000, windowMs: 200 })).toBeGreaterThan(2_800);
  });
});

describe("making a meeting", () => {
  it("the admin's switch is off by default: no entry, the APIs refuse; on: a meeting conversation and its row", async () => {
    const t = await start({ on: false });
    const st = (await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json<MeetingsState>();
    expect(st).toMatchObject({ enabled: false, reason: "meeting_disabled", open: null });
    expect(st.pieceSeconds).toBe(MEETING_LIMITS.pieceSeconds);
    const no = await t.api(t.f.cookies.owner, "POST", "/api/meetings", {});
    expect([no.statusCode, no.json().error]).toEqual([403, "meeting_disabled"]);
    expect((await t.api(t.f.cookies.admin, "GET", "/api/admin/meetings")).json()).toEqual({ enabled: false });
    expect((await t.api(t.f.cookies.owner, "GET", "/api/admin/meetings")).statusCode).toBe(403);
    const on = await t.api(t.f.cookies.admin, "PUT", "/api/admin/meetings", { enabled: true });
    expect([on.statusCode, on.json()]).toEqual([200, { enabled: true }]);
    expect((await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json<MeetingsState>().enabled).toBe(true);

    const m = await t.create();
    expect(m.conversation).toMatchObject({ kind: "meeting", owned: true });
    expect(m.conversation.title).toMatch(/^회의 11월 30일 14:00$/);
    expect(m.meeting).toMatchObject({ status: "recording", version: 0, transcribedUntilMs: 0 });
    expect(m.recorderSession.length).toBeGreaterThan(20);
    // Only the session's hash is stored.
    const row = t.db.select().from(meetings).get()!;
    expect(row.recorderSession).not.toContain(m.recorderSession);
    expect(row.recorderSession).toBe(crypto.createHash("sha256").update(m.recorderSession).digest("hex"));
    expect((await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json<MeetingsState>().open).toEqual({
      conversationId: m.conversation.id,
    });
    // The conversation reads as a meeting; the list has it.
    expect(
      (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${m.conversation.id}`)).json().kind,
    ).toBe("meeting");
  });

  it("one recording per user (in the database too) and one on the whole server", async () => {
    const t = await start();
    const m = await t.create();
    const again = await t.api(t.f.cookies.owner, "POST", "/api/meetings", {});
    expect([again.statusCode, again.json()]).toEqual([
      409,
      { error: "meeting_open", conversationId: m.conversation.id },
    ]);
    const other = await t.api(t.f.cookies.stranger, "POST", "/api/meetings", {});
    expect([other.statusCode, other.json().error]).toEqual([409, "meeting_busy"]);
    // The partial unique index holds even past the service.
    const c2 = t.app.conversations!.create(t.f.users.owner.id, { kind: "meeting" });
    expect(() =>
      t.db
        .insert(meetings)
        .values({
          conversationId: c2.id,
          ownerId: t.f.users.owner.id,
          status: "recording",
          recorderSession: "x",
          startedAt: 1,
          lastPieceAt: 1,
          boot: "b",
          createdAt: 1,
          updatedAt: 1,
        })
        .run(),
    ).toThrow(/UNIQUE/);
    // Nothing half-made: one meeting conversation of the owner's (the one above, plus the bare test row).
    expect(t.db.select().from(meetings).all()).toHaveLength(1);
  });

  it("not allowed to use the local transcription, or not installed: refused, nothing made", async () => {
    const t = await start({ state: () => ({ state: "not_installed", reason: "x" }) });
    const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", {});
    expect([r.statusCode, r.json().error]).toEqual([503, "meeting_unavailable"]);
    const u = await start();
    const set = await u.api(u.f.cookies.admin, "PUT", `/api/admin/users/${u.f.users.stranger.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(set.statusCode, set.body).toBe(200);
    const no = await u.api(u.f.cookies.stranger, "POST", "/api/meetings", {});
    expect([no.statusCode, no.json().error]).toEqual([403, "meeting_not_allowed"]);
    const full = await start({ free: 1024 });
    const d = await full.api(full.f.cookies.owner, "POST", "/api/meetings", {});
    expect([d.statusCode, d.json().error]).toEqual([507, "meeting_disk_full"]);
    for (const x of [t, u, full]) expect(x.db.select().from(meetings).all()).toEqual([]);
  });
});

describe("receiving pieces", () => {
  it("the session's tab only; same number + same bytes is a success, other bytes a conflict; checked bytes", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    const p1 = piece(SPEECH(100));
    const code = async (r: Awaited<ReturnType<typeof t.put>>) => [r.statusCode, r.json().error];
    expect(await code(await t.put(id, 1, p1))).toEqual([403, "meeting_session_mismatch"]);
    expect(await code(await t.put(id, 1, p1, { session: "wrong-session-token" }))).toEqual([
      403,
      "meeting_session_mismatch",
    ]);
    // Another account: the resource check (the meeting is the owner's only).
    expect(
      (await t.put(id, 1, p1, { session: m.recorderSession, cookie: t.f.cookies.shared })).statusCode,
    ).toBe(403);
    expect(await code(await t.put(id, 0, p1, { session: m.recorderSession }))).toEqual([
      400,
      "meeting_piece_out_of_range",
    ]);
    expect(await code(await t.put(id, "x", p1, { session: m.recorderSession }))).toEqual([
      400,
      "meeting_piece_out_of_range",
    ]);
    expect(
      await code(
        await t.put(id, 1, Buffer.from("not a webm file".padEnd(200)), { session: m.recorderSession }),
      ),
    ).toEqual([415, "meeting_piece_type"]);
    expect(await code(await t.put(id, 1, p1, { session: m.recorderSession, type: "text/plain" }))).toEqual([
      415,
      "meeting_piece_type",
    ]);
    expect(await code(await t.put(id, 1, Buffer.alloc(0), { session: m.recorderSession }))).toEqual([
      400,
      "meeting_piece_empty",
    ]);
    expect(
      await code(
        await t.put(id, 1, Buffer.alloc(MEETING_LIMITS.pieceBytes + 1), { session: m.recorderSession }),
      ),
    ).toEqual([413, "meeting_piece_too_large"]);
    expect(await code(await t.put(id, 1, p1, { session: m.recorderSession, sha: "0".repeat(64) }))).toEqual([
      400,
      "meeting_piece_hash",
    ]);
    const sha = crypto.createHash("sha256").update(p1).digest("hex");
    const ok = await t.put(id, 1, p1, { session: m.recorderSession, sha });
    expect([ok.statusCode, ok.json()]).toEqual([201, { seq: 1, sha256: sha, duplicate: false }]);
    const again = await t.put(id, 1, p1, { session: m.recorderSession });
    expect([again.statusCode, again.json()]).toEqual([200, { seq: 1, sha256: sha, duplicate: true }]);
    expect(await code(await t.put(id, 1, piece(SPEECH(900)), { session: m.recorderSession }))).toEqual([
      409,
      "meeting_piece_conflict",
    ]);
    // Stored in the meeting's own folder — not among the conversation's files, not in a scratch folder.
    const dir = path.join(t.dataDir, "meetings", id);
    expect(fs.readdirSync(dir).filter((n) => n.startsWith("piece-"))).toEqual(["piece-1.webm"]);
    expect(fs.readFileSync(path.join(dir, "piece-1.webm")).equals(p1)).toBe(true);
    expect((fs.statSync(path.join(dir, "piece-1.webm")).mode & 0o077) === 0).toBe(true);
    expect((await t.api(t.f.cookies.owner, "GET", `/api/conversations/${id}/files`)).json().items).toEqual(
      [],
    );
    expect(t.db.select().from(meetingPieces).all()).toHaveLength(1);
  });

  it("the switch turned off: pieces refused, the recording stopped; what was transcribed stays", async () => {
    const t = await start();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    t.app.meetings!.setEnabled(false);
    const r = await t.put(m.conversation.id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    expect([r.statusCode, r.json().error]).toEqual([403, "meeting_disabled"]);
    await t.idle();
    const v = await t.view(m.conversation.id);
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_switched_off"]);
    expect((await t.segments(m.conversation.id)).map((s) => s.text)).toEqual(["말100"]);
    // Reading it stays possible.
    expect((await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json<MeetingsState>().reason).toBe(
      "meeting_disabled",
    );
  });
});

describe("transcribing", () => {
  it("pieces in order: cut at the quiet point, the tail carried into the next, times on the meeting, speakers", async () => {
    const t = await start({ script: { speakers: { 100: 0, 101: 1, 200: 1, 201: 0, 300: 0 } } });
    const m = await t.create();
    const id = m.conversation.id;
    // Out of order: piece 2 first waits for piece 1.
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    expect(t.calls.transcribe).toHaveLength(0);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 3, piece([[300, 30_000]]));
    await t.idle();
    // Unit 1: piece 1 up to its quiet point (28.6–29.0 s → the cut at 28.7 s); unit 2: the tail of 1 and 2 up to its
    // own quiet point; unit 3: the tail of 2, and 3 up to its quietest stretch (a constant: its first window).
    expect(t.calls.transcribe.map((c) => c.values)).toEqual([[100], [101, 200], [201, 300]]);
    expect(t.calls.transcribe[0]!.seconds).toBeCloseTo(28.7, 2);
    expect(t.calls.transcribe[1]!.seconds).toBeCloseTo(1.3 + 28.7, 2);
    const segs = await t.segments(id);
    expect(segs.map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      ["말100", 0, 28_600],
      ["말101", 29_000, 30_000],
      ["말200", 30_000, 58_600],
      ["말201", 59_000, 60_000],
      ["말300", 60_000, 87_100],
    ]);
    // Speakers: the window after each piece (the last 180 s) labelled them; numbers stable across windows.
    expect(segs.map((s) => s.speaker)).toEqual([0, 1, 1, 0, 0]);
    expect(t.calls.diarize.map((d) => Math.round(d.seconds))).toEqual([30, 60, 90]);
    const v = await t.view(id);
    expect(v).toMatchObject({
      status: "recording",
      recordedSeconds: 90,
      pieces: { received: 3, done: 3, failed: 0, missing: 0, pending: 0 },
      transcribedUntilMs: 87_100,
    });
    // `since`: only what changed after that version.
    const all = await t.transcript(id);
    expect((await t.transcript(id, all.version)).pieces).toEqual([]);
    await t.upload(m, 4, piece(SPEECH(400)));
    await t.idle();
    expect((await t.transcript(id, all.version)).pieces.map((p) => p.seq)).toEqual([4]);
  });

  it("회의 종료 before the last piece arrives: waits for it, transcribes it to its end, then ended", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const f = await t.finish(m, 2);
    expect([f.statusCode, f.json().status, f.json().expectedLastSeq]).toEqual([200, "finishing", 2]);
    // Again with the same number: the same answer; another number: a conflict; another session: refused.
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    expect([(await t.finish(m, 3)).statusCode, (await t.finish(m, 3)).json().error]).toEqual([
      409,
      "meeting_finish_conflict",
    ]);
    expect((await t.finish(m, 2, "other-session")).statusCode).toBe(403);
    // Past the last piece: refused.
    const late = await t.put(id, 3, piece(SPEECH(300)), { session: m.recorderSession });
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_piece_out_of_range"]);
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.pieces.done, v.pieces.missing]).toEqual(["ended", 2, 0]);
    // The last unit: the tail of 1 and all of 2 (not cut).
    expect(t.calls.transcribe.map((c) => c.values)).toEqual([[100], [101, 200, 201]]);
    expect(t.calls.transcribe[1]!.seconds).toBeCloseTo(1.3 + 30, 2);
    expect(v.transcribedUntilMs).toBe(60_000);
    expect((await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json<MeetingsState>().open).toBeNull();
    // A retry of a piece it has is still a success; nothing new is taken.
    const again = await t.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    expect([again.statusCode, again.json().duplicate]).toEqual([200, true]);
    const n = await t.put(id, 9, piece(SPEECH(900)), { session: m.recorderSession });
    expect([n.statusCode, n.json().error]).toEqual([409, "meeting_not_recording"]);
    // A finish with a number below a piece that came: a conflict.
    const u = await start();
    const m2 = await u.create();
    await u.upload(m2, 1, piece(SPEECH(100)));
    await u.upload(m2, 2, piece(SPEECH(200)));
    expect((await u.finish(m2, 1)).json().error).toBe("meeting_finish_conflict");
  });

  it("a piece that never comes: recorded missing (not skipped silently); the tail before it is transcribed alone", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.upload(m, 3, piece(SPEECH(300)));
    await t.idle();
    expect((await t.finish(m, 3)).json().status).toBe("finishing");
    await t.idle();
    expect((await t.view(id)).status).toBe("finishing");
    t.clock.t += 61_000;
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.pieces]).toEqual([
      "ended",
      { received: 2, done: 2, failed: 0, missing: 1, pending: 0 },
    ]);
    const tr = await t.transcript(id);
    expect(tr.pieces.map((p) => [p.seq, p.status, p.errorCode])).toEqual([
      [1, "done", null],
      [2, "missing", "meeting_piece_missing"],
      [3, "done", null],
    ]);
    // Piece 1's tail alone; piece 3 from its start (no carry over the hole), to its end (the last piece).
    expect(t.calls.transcribe.map((c) => c.values).sort()).toEqual([[100], [101], [300, 301]].sort());
    const segs = tr.pieces.flatMap((p) => p.segments);
    // Piece 3 starts where the hole of a nominal piece ends (60 s).
    expect(segs.find((s) => s.text === "말300")?.startMs).toBe(60_000);
    expect(segs.find((s) => s.text === "말101")?.startMs).toBe(29_000);
    // Too late for piece 2 now.
    const late = await t.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_piece_closed"]);
  });

  it("a hole during the recording is recorded missing once a later piece came long ago", async () => {
    const t = await start();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.upload(m, 3, piece(SPEECH(300)));
    await t.idle();
    expect(t.calls.transcribe).toHaveLength(1);
    t.clock.t += 91_000;
    await t.upload(m, 4, piece(SPEECH(400)));
    await t.idle();
    const tr = await t.transcript(m.conversation.id);
    expect(tr.pieces.map((p) => [p.seq, p.status])).toEqual([
      [1, "done"],
      [2, "missing"],
      [3, "done"],
      [4, "done"],
    ]);
  });

  it("a local transcription failure marks the piece failed — never an outside fallback; decode failures too", async () => {
    const t = await start({ script: { transcribeFails: new Set([2]), convertFails: new Set([3]) } });
    const m = await t.create();
    const id = m.conversation.id;
    for (const [seq, v] of [
      [1, 100],
      [2, 200],
      [3, 300],
      [4, 400],
    ] as const)
      await t.upload(m, seq, piece(SPEECH(v)));
    // Longer than a piece can be.
    await t.upload(
      m,
      5,
      piece([[500, (MEETING_LIMITS.pieceSeconds + MEETING_LIMITS.pieceSlackSeconds + 1) * 1000]]),
    );
    await t.idle();
    const tr = await t.transcript(id);
    expect(tr.pieces.map((p) => [p.seq, p.status, p.errorCode])).toEqual([
      [1, "done", null],
      [2, "failed", "meeting_stt_failed"],
      [3, "failed", "meeting_decode_failed"],
      [4, "done", null],
      [5, "failed", "meeting_piece_too_long"],
    ]);
    // Piece 1's tail (lost in piece 2's failed unit) is transcribed alone.
    expect(tr.pieces[0]!.segments.map((s) => s.text)).toEqual(["말100", "말101"]);
    // Piece 4 (after a piece that could not be read): from its own start; its tail transcribed alone (5 failed).
    expect(tr.pieces[3]!.segments.map((s) => s.text)).toEqual(["말400", "말401"]);
    expect((await t.view(id)).status).toBe("recording");
  });

  it("a step that hangs fails its piece (the slot is not held); the next piece goes on", async () => {
    let calls = 0;
    const s = scripted();
    const hang: AudioRunner = {
      ...s.runner,
      async transcribe(job, signal) {
        // The first unit never answers until it is stopped.
        if (++calls === 1)
          await new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
        if (signal?.aborted) return { ok: false, code: "audio_timeout" };
        return s.runner.transcribe(job, signal);
      },
    };
    const t = await start({ runner: hang, limits: { stepTimeoutMs: 50 } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const tr = await t.transcript(m.conversation.id);
    expect(tr.pieces.map((p) => [p.seq, p.status, p.errorCode])).toEqual([
      [1, "failed", "meeting_stt_failed"],
      [2, "done", null],
    ]);
    expect(tr.pieces[1]!.segments.map((x) => x.text)).toEqual(["말200"]);
  });

  it("past the longest meeting no piece is taken", async () => {
    const t = await start();
    const m = await t.create();
    t.db
      .update(meetings)
      .set({ recordedMs: (MEETING_LIMITS.maxSeconds + MEETING_LIMITS.pieceSeconds) * 1000 + 1 })
      .run();
    const r = await t.put(m.conversation.id, 1, piece(SPEECH(100)), { session: m.recorderSession });
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_too_long"]);
    const bad = await t.api(
      t.f.cookies.owner,
      "GET",
      `/api/meetings/${m.conversation.id}/transcript?since=-1`,
    );
    expect(bad.statusCode).toBe(400);
  });

  it("speakers that cannot be labelled leave the words without speakers", async () => {
    const t = await start({ script: { diarizeFails: true } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect((await t.segments(m.conversation.id)).map((s) => [s.text, s.speaker])).toEqual([["말100", null]]);
  });

  it("Whisper's times past the unit are cut or dropped", async () => {
    const t = await start({ script: { overrun: true } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect((await t.segments(m.conversation.id)).map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      ["말100", 0, 28_700],
    ]);
  });

  it("known secrets go: also one said across two pieces, and one registered after it was stored; logs carry no words", async () => {
    const head = "zzSYNTHmeet273";
    const tail = "splitsecretXYZ";
    const secret = head + tail;
    knownSecrets.add(secret);
    const later = "zzSYNTHlater273secretvalue";
    const t = await start({
      script: { texts: { 100: `제 키는 ${head}`, 101: tail, 200: `다음 안건이에요 ${later}` } },
    });
    const m = await t.create();
    const id = m.conversation.id;
    // The cut ends unit 1 after the head; the tail starts unit 2.
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const stored = JSON.stringify(t.db.select().from(meetingPieces).all());
    expect(stored).not.toContain(head);
    expect(stored).not.toContain(tail);
    expect(stored).toContain("[숨김]");
    expect(stored).toContain(later);
    knownSecrets.add(later);
    const out = JSON.stringify(await t.transcript(id));
    for (const s of [head, tail, later]) expect(out).not.toContain(s);
    // The log: fixed codes, numbers, ids — never a word of the meeting.
    const log = t.log.join("");
    expect(log).toContain("meeting.piece_done");
    for (const w of ["키는", "다음 안건", "말1", head, tail, later]) expect(log).not.toContain(w);
  });

  it("its own slot: runs while audio_transcribe is busy, whose busy answer is unchanged", async () => {
    const t = await start();
    // A busy audio_transcribe: its one call waits inside its convert.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const audioRunner: AudioRunner = {
      ...scripted().runner,
      async convert(job) {
        await gate;
        const out = path.join(workFolders(job.workdir).out, "audio.wav");
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(out, wavOf(pcmOf([[100, 2000]])));
        return { ok: true, wav: out, seconds: 2 };
      },
    };
    const sw = new AudioFallbackSwitch();
    const audio = new AudioTranscriber({
      db: t.db,
      dataDir: t.dataDir,
      files: () => t.app.files,
      runner: audioRunner,
      state: AVAILABLE,
      fallback: { switch: sw },
      watchMs: 10,
    });
    closers.push(() => audio.close());
    const scope = async (who: "owner" | "stranger") => {
      const c = t.app.conversations!.create(t.f.users[who].id);
      const up = await t.app.inject({
        method: "POST",
        url: `/api/conversations/${c.id}/files`,
        headers: {
          ...WRITE,
          cookie: t.f.cookies[who],
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent("녹음.m4a"),
          "x-upload-id": crypto.randomUUID(),
        },
        payload: Buffer.concat([
          Buffer.from([0, 0, 0, 0x18]),
          Buffer.from("ftypM4A ", "latin1"),
          Buffer.alloc(512),
        ]),
      });
      expect(up.statusCode, up.body).toBe(201);
      const file = up.json<UploadedFile>();
      const sent = await t.api(t.f.cookies[who], "POST", `/api/conversations/${c.id}/messages`, {
        text: "녹음",
        fileIds: [file.id],
      });
      expect(sent.statusCode, sent.body).toBe(201);
      const runId = sent.json<{ run: Run }>().run.id;
      for (let i = 0; i < 2000 && t.app.runs!.get(runId)!.endedAt === null; i++)
        await new Promise((r) => setTimeout(r, 5));
      t.db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(runId);
      return { scope: { userId: t.f.users[who].id, conversationId: c.id, runId }, file };
    };
    const a = await scope("owner");
    const b = await scope("stranger");
    const first = audio.run(a.scope, { fileId: a.file.id });
    await new Promise((r) => setTimeout(r, 20));
    // The meeting goes on meanwhile.
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    expect((await t.view(m.conversation.id)).pieces.done).toBe(2);
    // audio_transcribe's own slot is still taken by its first call — the same answer as ever.
    expect(await audio.run(b.scope, { fileId: b.file.id })).toEqual({ ok: false, code: "audio_busy" });
    release();
    expect((await first).ok).toBe(true);
  });
});

describe("no recovery (확정 사항 4)", () => {
  it("at start: recordings of another process stopped, transcripts kept, untranscribed pieces discarded", async () => {
    const db = createTestDb();
    const dataDir = path.join(tmp(), "data");
    const block = new Promise<void>(() => {});
    const t = await start({ db, dataDir });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.close();
    closers.pop();
    // Piece 2 arrived but was not transcribed when the process went.
    const dir = path.join(dataDir, "meetings", m.conversation.id);
    fs.writeFileSync(path.join(dir, "piece-2.webm"), piece(SPEECH(200)));
    db.insert(meetingPieces)
      .values({
        id: crypto.randomUUID(),
        meetingId: m.conversation.id,
        seq: 2,
        status: "received",
        sha256: "0".repeat(64),
        bytes: 1,
        receivedAt: 1,
        updatedAt: 1,
      })
      .run();
    // A folder no meeting owns any more, and a step folder of the last process.
    fs.mkdirSync(path.join(dataDir, "meetings", "orphan-meeting"), { recursive: true });
    fs.mkdirSync(path.join(dataDir, "meeting-scratch", "left-over"), { recursive: true });
    const t2 = await start({ db, dataDir, script: { block }, family: t.f });
    const v = await t2.view(m.conversation.id);
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_interrupted"]);
    const tr = await t2.transcript(m.conversation.id);
    expect(tr.pieces.map((p) => [p.seq, p.status])).toEqual([
      [1, "done"],
      [2, "discarded"],
    ]);
    expect(tr.pieces[0]!.segments.map((s) => s.text)).toEqual(["말100"]);
    expect(fs.existsSync(path.join(dir, "piece-2.webm"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "piece-1.webm"))).toBe(true);
    expect(fs.existsSync(path.join(dataDir, "meetings", "orphan-meeting"))).toBe(false);
    expect(fs.readdirSync(path.join(dataDir, "meeting-scratch"))).toEqual([]);
    // The user may start a new one.
    expect((await t2.api(t2.f.cookies.owner, "GET", "/api/meetings")).json<MeetingsState>().open).toBeNull();
  });

  it("a recording whose pieces stop coming (a closed tab) is stopped; the page's stop too", async () => {
    const t = await start();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    t.clock.t += 151_000;
    await t.idle();
    expect((await t.view(m.conversation.id)).errorCode).toBe("meeting_idle");
    const u = await start({ script: { block: new Promise<void>(() => {}) } });
    const m2 = await u.create();
    await u.upload(m2, 1, piece(SPEECH(100)));
    const s = await u.api(u.f.cookies.owner, "POST", `/api/meetings/${m2.conversation.id}/stop`, {
      reason: "upload_failed",
    });
    expect([s.statusCode, s.json().status, s.json().errorCode]).toEqual([
      200,
      "stopped",
      "meeting_upload_failed",
    ]);
    expect((await u.transcript(m2.conversation.id)).pieces.map((p) => p.status)).toEqual(["discarded"]);
    expect(
      (await u.api(u.f.cookies.stranger, "POST", `/api/meetings/${m2.conversation.id}/stop`, {})).statusCode,
    ).toBe(403);
  });
});

describe("owner only (확정 사항 7) and deleting", () => {
  it("a meeting is never shared, forked or linked publicly; its other artifacts neither", async () => {
    const t = await start({ publicLinks: true });
    const m = await t.create();
    const id = m.conversation.id;
    const share = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect([share.statusCode, share.json().error]).toEqual([409, "meeting_private"]);
    const r = t.app.runs!.begin({
      conversationId: id,
      userId: t.f.users.owner.id,
      prepare: () => ({
        user: t.app.conversations!.append(id, { role: "user", parts: [{ type: "text", text: "q" }] }),
        assistant: t.app.conversations!.append(id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    const { artifact: a } = t.app.artifacts!.create(
      { userId: t.f.users.owner.id, conversationId: id, runId: r.run.id },
      { kind: "markdown", title: "메모", content: "# 메모" },
    );
    const aShare = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${a.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect([aShare.statusCode, aShare.json().error]).toEqual([409, "meeting_private"]);
    const link = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${a.id}/public-links`, {
      version: 1,
    });
    expect([link.statusCode, link.json().error]).toEqual([409, "meeting_private"]);
    // A share row made past the API (it cannot be made through it): the fork still refuses.
    const s = shareWithShared(t.f, id);
    const fork = await t.api(t.f.cookies.shared, "POST", `/api/shares/${s.id}/fork`, {});
    expect([fork.statusCode, fork.json().error]).toEqual([409, "meeting_private"]);
    // A normal conversation still shares.
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(ok.statusCode, ok.body).toBe(201);
    // The meeting's state and transcript: the owner's only.
    for (const who of ["shared", "admin", "stranger"] as const) {
      expect((await t.api(t.f.cookies[who], "GET", `/api/meetings/${id}`)).statusCode).toBe(403);
      expect((await t.api(t.f.cookies[who], "GET", `/api/meetings/${id}/transcript`)).statusCode).toBe(403);
    }
  });

  it("deleting the conversation stops its step and removes its folder (the deletion job checks again)", async () => {
    let release!: () => void;
    const block = new Promise<void>((r) => (release = r));
    const t = await start({ script: { block } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    const working = t.idle();
    for (let i = 0; i < 200 && t.calls.transcribe.length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    expect(t.calls.transcribe).toHaveLength(1);
    const dir = path.join(t.dataDir, "meetings", id);
    expect(fs.existsSync(dir)).toBe(true);
    const del = await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
    expect(del.statusCode).toBe(200);
    await working;
    expect(t.calls.aborted).toBe(1);
    expect(fs.existsSync(dir)).toBe(false);
    expect(t.db.select().from(meetings).all()).toEqual([]);
    expect(t.db.select().from(meetingPieces).all()).toEqual([]);
    // Something put back meanwhile: the deletion job removes it too.
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "piece-9.webm"), "x");
    await t.app.purge!.idle();
    expect(fs.existsSync(dir)).toBe(false);
    expect(t.app.purge!.pendingFor(id)).toBe(0);
    release();
    // No step folder left behind.
    expect(fs.readdirSync(path.join(t.dataDir, "meeting-scratch"))).toEqual([]);
  });
});
