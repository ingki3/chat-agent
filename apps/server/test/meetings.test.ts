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
import { HOLD, holdSplit, maskMeeting, maskStream, renderHeld, type Held } from "../src/meetings/redact.js";
import { fixtureMeetingRunner } from "../src/meetings/fixture.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { KnownSecrets, knownMasks, knownSecrets } from "../src/secrets/known.js";
import { createFamily, PW, shareWithShared, type Family } from "./helpers/permission-matrix.js";
import { meterWork } from "./helpers/work-meter.js";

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

  it("the switch turned off: every meeting API but the state refuses, work stops; what was transcribed stays", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    t.app.meetings!.setEnabled(false);
    const r = await t.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    expect([r.statusCode, r.json().error]).toEqual([403, "meeting_disabled"]);
    for (const res of [
      await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}`),
      await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}/transcript`),
      await t.finish(m, 1),
      await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {}),
    ])
      expect([res.statusCode, res.json().error]).toEqual([403, "meeting_disabled"]);
    await t.idle();
    const v = t.app.meetings!.view(id)!;
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_switched_off"]);
    expect(t.app.meetings!.transcript(id)!.pieces.flatMap((p) => p.segments.map((x) => x.text))).toEqual([
      "말100",
    ]);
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
    // The recording is closed: nothing is taken any more, not even the same piece again (review r1 P1-4).
    const again = await t.put(id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    expect([again.statusCode, again.json().error]).toEqual([409, "meeting_not_recording"]);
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
      { received: 2, done: 2, failed: 0, missing: 1, pending: 0, waiting: 0 },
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
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_not_recording"]);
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
    // Too late for it now (the recording goes on).
    const late = await t.put(m.conversation.id, 2, piece(SPEECH(200)), { session: m.recorderSession });
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_piece_closed"]);
  });

  it("a local transcription failure stops the meeting (never an outside fallback); what was transcribed stays", async () => {
    const t = await start({ script: { transcribeFails: new Set([2]) } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const v = await t.view(id);
    // Transcribed up to piece 1's cut (its tail was in piece 2's failed unit), and said so.
    expect([v.status, v.errorCode, v.transcribedUntilMs, v.pieces.pending]).toEqual([
      "stopped",
      "meeting_stt_failed",
      28_700,
      0,
    ]);
    const tr = await t.transcript(id);
    expect(tr.pieces.map((p) => [p.seq, p.status, p.errorCode])).toEqual([
      [1, "done", null],
      [2, "failed", "meeting_stt_failed"],
    ]);
    expect(tr.pieces[0]!.segments.map((x) => x.text)).toEqual(["말100"]);
    // Nothing more is taken.
    const late = await t.put(id, 3, piece(SPEECH(300)), { session: m.recorderSession });
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_not_recording"]);
    expect(t.calls.transcribe).toHaveLength(2);
  });

  it("a piece ffmpeg cannot read, or one longer than a piece can be: the meeting stops with that code", async () => {
    const a = await start({ script: { convertFails: new Set([1]) } });
    const ma = await a.create();
    await a.upload(ma, 1, piece(SPEECH(100)));
    await a.idle();
    expect((await a.view(ma.conversation.id)).errorCode).toBe("meeting_decode_failed");
    const b = await start();
    const mb = await b.create();
    await b.upload(
      mb,
      1,
      piece([[500, (MEETING_LIMITS.pieceSeconds + MEETING_LIMITS.pieceSlackSeconds + 1) * 1000]]),
    );
    await b.idle();
    const v = await b.view(mb.conversation.id);
    expect([v.status, v.errorCode, b.calls.transcribe.length]).toEqual([
      "stopped",
      "meeting_piece_too_long",
      0,
    ]);
  });

  it("a step that hangs fails its piece and stops the meeting (the slot is not held)", async () => {
    const s = scripted();
    const hang: AudioRunner = {
      ...s.runner,
      async transcribe(_job, signal) {
        await new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
        return { ok: false, code: "audio_timeout" };
      },
    };
    const t = await start({ runner: hang, limits: { stepTimeoutMs: 50 } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const tr = await t.transcript(m.conversation.id);
    expect(tr.pieces.map((p) => [p.seq, p.status, p.errorCode])).toEqual([
      [1, "failed", "meeting_stt_failed"],
    ]);
    expect((await t.view(m.conversation.id)).status).toBe("stopped");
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
    const stored = () => JSON.stringify(t.db.select().from(meetingPieces).all());
    expect(stored()).not.toContain(head);
    expect(stored()).not.toContain(tail);
    // Registered while its words are still held back (the last 64 characters): masked from the next read on.
    knownSecrets.add(later);
    const out = JSON.stringify(await t.transcript(id));
    for (const s of [head, tail, later]) expect(out).not.toContain(s);
    expect((await t.segments(id)).map((x) => x.text).join("")).toContain("[숨김]");
    // 회의 종료: everything stored, masked.
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.idle();
    for (const s of [head, tail, later]) expect(stored()).not.toContain(s);
    expect(stored()).toContain("[숨김]");
    expect(stored()).toContain("다음 안건이에요");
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
    const long = "첫 조각에서 받아쓴 긴 문장이에요. ".repeat(12);
    const t = await start({ db, dataDir, script: { texts: { 100: long } } });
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
    // Its stored words stay; the last 64 characters held back in memory went with the process (확정 사항 4).
    const said = long.trim();
    expect(tr.pieces[0]!.segments.map((s) => s.text)).toEqual([said.slice(0, said.length - HOLD)]);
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

/** Review round 1 of PR #274 (Codex's contract tests, ported): each one failed before its fix. */
describe("review r1 contracts", () => {
  it("concurrent creates leave one complete meeting", async () => {
    const t = await start();
    const r = await Promise.all([
      t.api(t.f.cookies.owner, "POST", "/api/meetings", {}),
      t.api(t.f.cookies.stranger, "POST", "/api/meetings", {}),
    ]);
    expect(r.map((x) => x.statusCode).sort()).toEqual([201, 409]);
    expect(t.db.$client.prepare("select count(*) n from conversations where kind='meeting'").get()).toEqual({
      n: 1,
    });
  });

  it("P1-1: a third ordinary piece keeps the masking of a secret split across the first two", async () => {
    const head = "zzSYNTHmeet273r1";
    const tail = "splitsecretR1XYZ";
    knownSecrets.add(head + tail);
    const t = await start({ script: { texts: { 100: `제 키는 ${head}`, 101: tail, 200: "안건" } } });
    const m = await t.create();
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    const stored = () => JSON.stringify(t.app.meetings!.pieces(m.conversation.id));
    expect(stored()).not.toContain(tail);
    await t.upload(m, 3, piece(SPEECH(300)));
    await t.idle();
    expect(stored()).not.toContain(tail);
    expect(stored()).not.toContain(head);
    expect(JSON.stringify(await t.transcript(m.conversation.id))).not.toContain(tail);
  });

  it("P1-1: a secret registered later, said across two pieces, is masked in both by the stored rescrub", async () => {
    const head = "zzLATEmeet273r1";
    const tail = "secondhalfR1XYZ";
    const t = await start({ script: { texts: { 100: head, 101: tail, 200: "agenda" } } });
    const m = await t.create();
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    await t.finish(m, 2);
    await t.idle();
    knownSecrets.add(head + tail);
    await t.app.storedRescrub!.idle();
    const rows = JSON.stringify(t.app.meetings!.pieces(m.conversation.id));
    expect([rows.includes(head), rows.includes(tail)]).toEqual([false, false]);
    expect(JSON.stringify(await t.transcript(m.conversation.id))).not.toContain(tail);
  });

  it("P1-3: a failed last tail is not reported transcribed: stopped, the real time", async () => {
    const t = await start({ script: { transcribeFails: new Set([2]) } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.finish(m, 1);
    await t.idle();
    const v = await t.view(m.conversation.id);
    expect([v.status, v.errorCode, v.transcribedUntilMs]).toEqual(["stopped", "meeting_stt_failed", 28_700]);
  });

  it("P1-3: a worker failure stops the meeting", async () => {
    const t = await start({ script: { transcribeFails: new Set([1]) } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect((await t.view(m.conversation.id)).status).toBe("stopped");
  });

  it("P1-4: switched off, an ended meeting's detail, transcript, the same piece again, finish and stop refuse", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    const buf = piece(SPEECH(100));
    await t.upload(m, 1, buf);
    await t.idle();
    await t.finish(m, 1);
    await t.idle();
    t.app.meetings!.setEnabled(false);
    const rs = [
      await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}`),
      await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}/transcript`),
      await t.put(id, 1, buf, { session: m.recorderSession }),
      await t.finish(m, 1),
      await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {}),
    ];
    expect(rs.map((x) => x.statusCode)).toEqual([403, 403, 403, 403, 403]);
    // Switched on again: a piece the meeting has, after it ended, is not taken as a success any more.
    t.app.meetings!.setEnabled(true);
    const again = await t.put(id, 1, buf, { session: m.recorderSession });
    expect([again.statusCode, again.json().error]).toEqual([409, "meeting_not_recording"]);
  });

  it("P1-4: switching off stops a meeting still finishing its work, and its step", async () => {
    let release!: () => void;
    const t = await start({ script: { block: new Promise<void>((r) => (release = r)) } });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.finish(m, 1);
    const working = t.idle();
    for (let i = 0; i < 200 && t.calls.transcribe.length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    t.app.meetings!.setEnabled(false);
    await working;
    release();
    const v = t.app.meetings!.view(m.conversation.id)!;
    expect([v.status, v.errorCode, t.calls.aborted]).toEqual(["stopped", "meeting_switched_off", 1]);
  });

  it("P1-5: the permission taken back stops the meeting; nothing more is transcribed", async () => {
    const t = await start();
    const m = await t.create(t.f.cookies.stranger);
    const set = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.stranger.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(set.statusCode).toBe(200);
    const r = await t.put(m.conversation.id, 1, piece(SPEECH(100)), {
      session: m.recorderSession,
      cookie: t.f.cookies.stranger,
    });
    expect([r.statusCode, r.json().error]).toEqual([403, "meeting_not_allowed"]);
    await t.idle();
    expect(t.calls.transcribe).toHaveLength(0);
    expect(t.app.meetings!.view(m.conversation.id)!.errorCode).toBe("meeting_not_allowed");
  });

  it("P1-5: taken back while a piece waits: the worker does not transcribe it", async () => {
    const s = scripted();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held = 0;
    const t = await start({
      runner: {
        ...s.runner,
        async convert(job, sig) {
          if (++held === 1) await gate;
          return s.runner.convert(job, sig);
        },
      },
    });
    const m = await t.create(t.f.cookies.stranger);
    const put = (seq: number) =>
      t.put(m.conversation.id, seq, piece(SPEECH(seq * 100)), {
        session: m.recorderSession,
        cookie: t.f.cookies.stranger,
      });
    expect((await put(1)).statusCode).toBe(201);
    for (let i = 0; i < 200 && held === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect((await put(2)).statusCode).toBe(201);
    const set = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.stranger.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(set.statusCode).toBe(200);
    release();
    await t.idle();
    // Piece 2 waited for the slot: it is never transcribed, and the meeting stopped.
    expect(s.calls.transcribe).toHaveLength(0);
    const v = t.app.meetings!.view(m.conversation.id)!;
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_not_allowed"]);
  });

  it("P2-1: a missing first piece leaves nothing transcribed without a hole", async () => {
    const t = await start();
    const m = await t.create();
    await t.finish(m, 2);
    await t.upload(m, 2, piece(SPEECH(200)));
    t.clock.t += 61_000;
    await t.idle();
    const v = await t.view(m.conversation.id);
    expect([v.status, v.transcribedUntilMs, v.pieces.missing]).toEqual(["ended", 0, 1]);
  });

  it("P2-1: the gap timer starts at the first evidence of a hole", async () => {
    const t = await start();
    const m = await t.create();
    await t.upload(m, 3, piece(SPEECH(300)));
    t.clock.t += 89_000;
    await t.upload(m, 2, piece(SPEECH(200)));
    t.clock.t += 2_000;
    await t.idle();
    expect((await t.view(m.conversation.id)).pieces.missing).toBe(1);
  });

  it("P2-2: ending while the last speakers are labelled keeps work pending until they are in", async () => {
    const s = scripted();
    let release!: () => void;
    const waiting = new Promise<void>((r) => (release = r));
    let signalStart!: () => void;
    const started = new Promise<void>((r) => (signalStart = r));
    const runner: AudioRunner = {
      ...s.runner,
      async diarize(job, sig) {
        signalStart();
        await waiting;
        return s.runner.diarize(job, sig);
      },
    };
    const t = await start({ runner });
    const m = await t.create();
    await t.finish(m, 1);
    await t.upload(m, 1, piece(SPEECH(100)));
    await started;
    const mid = await t.view(m.conversation.id);
    release();
    await t.idle();
    const after = await t.view(m.conversation.id);
    expect(mid.pieces.pending).toBeGreaterThan(0);
    expect(after.version).toBeGreaterThan(mid.version);
    expect(after.pieces.pending).toBe(0);
  });

  it("P2-3: a restart stops a meeting whose last tail was not transcribed yet (and does not transcribe it)", async () => {
    const t = await start();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const id = m.conversation.id;
    await t.app.close();
    closers.pop();
    t.db.$client
      .prepare(
        // Its last piece in, its tail still to transcribe: since review r2 (ROOT B) such a meeting is `finishing`
        // until the tail is stored — never `ended` with work left.
        "update meetings set status='finishing', expected_last_seq=1, finish_requested_at=started_at where conversation_id=?",
      )
      .run(id);
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    const v = await later.view(id);
    expect([v.status, v.errorCode, later.calls.transcribe.length]).toEqual([
      "stopped",
      "meeting_interrupted",
      0,
    ]);
  });

  it("P2-3: a restart removes a piece moved in before its row committed", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.close();
    closers.pop();
    const orphan = path.join(t.dataDir, "meetings", id, "piece-2.webm");
    fs.writeFileSync(orphan, piece(SPEECH(200)));
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    expect((await later.view(id)).status).toBe("stopped");
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(path.join(t.dataDir, "meetings", id, "piece-1.webm"))).toBe(true);
  });

  it("P2-4: WebM is read as its EBML header's DocType; ffmpeg decodes no more than a piece may be", async () => {
    // "webm" elsewhere in the header (not its DocType) is not WebM.
    const fake = Buffer.alloc(64);
    Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x8a, 0x42, 0x86, 0x81, 0x01, 0xec, 0x84]).copy(fake);
    fake.write("webm", 11, "latin1");
    expect(isWebm(fake)).toBe(false);
    // A header longer than what was read is not taken on trust.
    const cut = Buffer.from(WEBM_HEAD.subarray(0, 20));
    expect(isWebm(cut)).toBe(false);
    const seen: (number | undefined)[] = [];
    const s = scripted();
    const t = await start({
      runner: {
        ...s.runner,
        async convert(job, sig) {
          seen.push(job.maxSeconds);
          return s.runner.convert(job, sig);
        },
      },
    });
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect(seen).toEqual([MEETING_LIMITS.pieceSeconds + MEETING_LIMITS.pieceSlackSeconds + 1]);
  });

  it("P2-5: a write that fails while a piece comes in: the temporary file goes, a storage error (not 404)", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    // The meeting's folder made unwritable: the piece cannot be written while it comes in.
    const dir = path.join(t.dataDir, "meetings", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.chmodSync(dir, 0o500);
    const r = await t.put(id, 1, piece(SPEECH(100)), { session: m.recorderSession });
    fs.chmodSync(dir, 0o700);
    expect([r.statusCode, r.json().error]).toEqual([507, "meeting_storage_failed"]);
    expect(fs.readdirSync(path.join(t.dataDir, "meetings", id)).filter((n) => n.startsWith(".tmp-"))).toEqual(
      [],
    );
  });

  it("P2-5: a start-up clean-up never walks a meetings folder that is a link", async () => {
    const t = await start();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.close();
    closers.pop();
    const outside = tmp();
    fs.writeFileSync(path.join(outside, "keep.txt"), "x");
    fs.mkdirSync(path.join(outside, "not-a-meeting"));
    const root = path.join(t.dataDir, "meetings");
    fs.renameSync(root, path.join(t.dataDir, "meetings-real"));
    fs.symlinkSync(outside, root);
    await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    expect(fs.readdirSync(outside).sort()).toEqual(["keep.txt", "not-a-meeting"]);
  });

  it("at eight pieces the window handed to Nemotron stays 180 seconds", async () => {
    const t = await start();
    const m = await t.create();
    for (let i = 1; i <= 8; i++) {
      await t.upload(m, i, piece(SPEECH(i * 100)));
      await t.idle();
    }
    expect(t.calls.diarize.map((d) => Math.round(d.seconds))).toEqual([30, 60, 90, 120, 150, 180, 180, 180]);
  });
});

/** Review round 2 of PR #274 (Codex's tests, ported): masking only grows (ROOT A); remaining work is state (ROOT B). */
describe("review r2 contracts", () => {
  function gatedSpeaker() {
    const s = scripted();
    let release!: () => void;
    let started!: () => void;
    let signal: AbortSignal | undefined;
    const wait = new Promise<void>((r) => (release = r));
    const entered = new Promise<void>((r) => (started = r));
    const runner: AudioRunner = {
      ...s.runner,
      async diarize(job, sig) {
        signal = sig;
        started();
        await Promise.race([
          wait,
          new Promise<void>((res) => sig?.addEventListener("abort", () => res(), { once: true })),
        ]);
        return s.runner.diarize(job, sig);
      },
    };
    return { runner, entered, release, aborted: () => signal?.aborted, calls: s.calls };
  }
  const finishAs = (
    t: Awaited<ReturnType<typeof start>>,
    cookie: string,
    m: CreateMeetingResponse,
    lastSeq: number,
  ) =>
    t.app.inject({
      method: "POST",
      url: `/api/meetings/${m.conversation.id}/finish`,
      headers: { ...WRITE, cookie, [MEETING_SESSION_HEADER]: m.recorderSession },
      payload: { lastSeq },
    });
  const revoke = (t: Awaited<ReturnType<typeof start>>) =>
    t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.stranger.id}/skills`, {
      skills: ["python-scratchpad"],
    });

  it("ROOT A: a cut-off prefix of a known secret at a piece's end is never stored in plain text", async () => {
    const prefix = "reviewwordSample273";
    knownSecrets.add(`${prefix}RemainingWord`);
    const t = await start({ script: { texts: { 100: prefix } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect(JSON.stringify(t.app.meetings!.pieces(id))).not.toContain(prefix);
    expect(JSON.stringify(await t.transcript(id))).not.toContain(prefix);
  });

  it("ROOT A: speech masked by a rescrub stays masked when more speech arrives", async () => {
    const first = "reviewLateA273";
    const second = "reviewLateB273";
    const t = await start({ script: { texts: { 100: first, 101: second, 200: "agenda" } } });
    const m = await t.create();
    const id = m.conversation.id;
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    knownSecrets.add(first + second);
    await t.app.storedRescrub!.idle();
    const raw = () => JSON.stringify(t.app.meetings!.pieces(id));
    expect(raw()).not.toContain(second);
    await t.upload(m, 3, piece(SPEECH(300)));
    await t.idle();
    expect(raw()).not.toContain(second);
    expect(raw()).not.toContain(first);
    expect(JSON.stringify(await t.transcript(id))).not.toContain(second);
  });

  it("ROOT A: after a stored rescrub the versioned transcript returns the corrected pieces", async () => {
    const head = "sampleVersionA273";
    const tail = "sampleVersionB273";
    const t = await start({ script: { texts: { 100: head, 101: tail, 200: "agenda" } } });
    const m = await t.create();
    const id = m.conversation.id;
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    // Ended: everything stored (nothing held back), then the value registered.
    await t.finish(m, 2);
    await t.idle();
    const since = (await t.transcript(id)).version;
    knownSecrets.add(head + tail);
    await t.app.storedRescrub!.idle();
    const delta = await t.transcript(id, since);
    expect([delta.version > since, delta.pieces.length]).toEqual([true, 2]);
    expect(JSON.stringify(delta)).not.toContain(tail);
  });

  it("ROOT B: a meeting is not ended while its last speakers are being labelled", async () => {
    const g = gatedSpeaker();
    const t = await start({ runner: g.runner });
    const m = await t.create();
    const id = m.conversation.id;
    await t.finish(m, 1);
    await t.upload(m, 1, piece(SPEECH(100)));
    await g.entered;
    const mid = await t.view(id);
    expect([mid.status, mid.pieces.pending]).toEqual(["finishing", 1]);
    g.release();
    await t.idle();
    const after = await t.view(id);
    expect([after.status, after.pieces.pending]).toEqual(["ended", 0]);
    expect((await t.segments(id)).every((x) => x.speaker !== null)).toBe(true);
  });

  it("ROOT B: switched off during the final speaker step, it stops for good", async () => {
    const g = gatedSpeaker();
    const t = await start({ runner: g.runner });
    const m = await t.create();
    const id = m.conversation.id;
    await t.finish(m, 1);
    await t.upload(m, 1, piece(SPEECH(100)));
    await g.entered;
    expect((await t.view(id)).pieces.pending).toBe(1);
    t.app.meetings!.setEnabled(false);
    const aborted = g.aborted();
    t.app.meetings!.setEnabled(true);
    g.release();
    await t.idle();
    const v = await t.view(id);
    expect([aborted, v.status, v.errorCode]).toEqual([true, "stopped", "meeting_switched_off"]);
    expect((await t.segments(id)).some((x) => x.speaker !== null)).toBe(false);
  });

  it("ROOT B: the permission taken back while only the last speakers remain stops the meeting", async () => {
    const g = gatedSpeaker();
    const t = await start({ runner: g.runner });
    const c = t.f.cookies.stranger;
    const m = await t.create(c);
    const id = m.conversation.id;
    expect((await finishAs(t, c, m, 1)).statusCode).toBe(200);
    expect(
      (await t.put(id, 1, piece(SPEECH(100)), { session: m.recorderSession, cookie: c })).statusCode,
    ).toBe(201);
    await g.entered;
    await revoke(t);
    g.release();
    await t.idle();
    const v = t.app.meetings!.view(id)!;
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_not_allowed"]);
  });

  it("ROOT B: a restart during the final speaker step leaves the meeting stopped", async () => {
    const g = gatedSpeaker();
    const t = await start({ runner: g.runner });
    const m = await t.create();
    const id = m.conversation.id;
    await t.finish(m, 1);
    await t.upload(m, 1, piece(SPEECH(100)));
    await g.entered;
    await t.app.close();
    closers.pop();
    const later = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    await later.idle();
    const v = await later.view(id);
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_interrupted"]);
  });

  it("ROOT B: an ended meeting stays ended when a late piece comes after the permission changed", async () => {
    const t = await start();
    const c = t.f.cookies.stranger;
    const m = await t.create(c);
    const id = m.conversation.id;
    expect((await finishAs(t, c, m, 0)).statusCode).toBe(200);
    await t.idle();
    expect(t.app.meetings!.view(id)?.status).toBe("ended");
    await revoke(t);
    const res = await t.put(id, 1, piece(SPEECH(100)), { session: m.recorderSession, cookie: c });
    expect([res.statusCode, t.app.meetings!.view(id)?.status]).toEqual([409, "ended"]);
  });

  it("ROOT B: the same piece again after the permission went keeps a completed meeting ended", async () => {
    const t = await start();
    const c = t.f.cookies.stranger;
    const m = await t.create(c);
    const id = m.conversation.id;
    expect((await finishAs(t, c, m, 1)).statusCode).toBe(200);
    const put = () => t.put(id, 1, piece(SPEECH(100)), { session: m.recorderSession, cookie: c });
    expect((await put()).statusCode).toBe(201);
    await t.idle();
    expect(t.app.meetings!.view(id)?.status).toBe("ended");
    await revoke(t);
    expect((await put()).statusCode).toBe(409);
    expect(t.app.meetings!.view(id)?.status).toBe("ended");
  });

  it("P1-3: an unreadable last tail is a failure: stopped, the words and the real time kept", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect((await t.view(id)).transcribedUntilMs).toBe(28_700);
    fs.unlinkSync(path.join(t.dataDir, "meetings", id, "pcm-1.raw"));
    await t.finish(m, 1);
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.errorCode, v.transcribedUntilMs]).toEqual([
      "stopped",
      "meeting_decode_failed",
      28_700,
    ]);
    const p = (await t.transcript(id)).pieces[0]!;
    expect([p.status, p.errorCode, p.segments.map((x) => x.text)]).toEqual([
      "done",
      "meeting_decode_failed",
      ["말100"],
    ]);
  });

  it("P1-3: a failed last tail is told on the piece as well as on the meeting", async () => {
    const t = await start({ script: { transcribeFails: new Set([2]) } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.finish(m, 1);
    await t.idle();
    const v = await t.view(id);
    const p = (await t.transcript(id)).pieces[0]!;
    expect([v.errorCode, p.errorCode]).toEqual(["meeting_stt_failed", "meeting_stt_failed"]);
  });

  it("P2-5: an fsync failure removes the temporary file and answers a storage error", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    const spy = vi.spyOn(fs, "fsyncSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
    });
    try {
      const res = await t.put(id, 1, piece(SPEECH(100)), { session: m.recorderSession });
      const entries = fs.readdirSync(path.join(t.dataDir, "meetings", id));
      expect([res.statusCode, res.json().error, entries.length, t.app.meetings!.pieces(id).length]).toEqual([
        507,
        "meeting_storage_failed",
        0,
        0,
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

/**
 * Review round 3 of PR #274 and its replan (Codex's comparison tests, ported): the boundary state is in the
 * database (open matches: secret id + matched characters), never the words in memory.
 */
describe("review r3 contracts (replan)", () => {
  it("maskStream: one knownMasks over the held words and the new ones; the last HOLD units held; held masks kept", () => {
    const reg = new KnownSecrets();
    const value = "zzSYNTHstream273value";
    reg.add(value);
    const filler = "가".repeat(HOLD + 6);
    // Unit 1 ends with the value's first half: the last HOLD units (the half among them) are held.
    const a = maskStream(undefined, [{ rowId: "r1", index: 0, raw: filler + value.slice(0, 9) }], false, reg);
    expect(a.writes).toEqual([{ rowId: "r1", index: 0, text: "가".repeat(15) }]);
    expect(a.held.parts.map((p) => p.raw.length)).toEqual([HOLD]);
    // Unit 2 brings the rest: the held words and these are one text — the value masked on both sides of the split.
    const b = maskStream(
      a.held,
      [{ rowId: "r2", index: 0, raw: value.slice(9) + "다".repeat(HOLD + 6) }],
      false,
      reg,
    );
    expect(b.writes[0]).toEqual({ rowId: "r1", index: 0, text: `${"가".repeat(HOLD - 9)}[숨김]` });
    expect(b.writes[1]!.rowId).toBe("r2");
    expect(b.writes.map((w) => w.text).join("")).not.toContain(value.slice(9));
    // A value registered while its words are held: marked with the stored words before them, kept when stored.
    const late = "zzSYNTHheldlate273";
    // (At least 8 characters of it: as `knownMasks` with `tail`, a shorter beginning at the very end is not masked.)
    const c0 = maskStream(undefined, [{ rowId: "r1", index: 0, raw: `말 ${late.slice(0, 9)}` }], false, reg);
    reg.add(late);
    const marked = maskMeeting(["앞에 저장된 말 "], c0.held, reg) as { stored: string[]; held: Held };
    expect(marked.stored).toEqual(["앞에 저장된 말 "]);
    expect(
      renderHeld(marked.held, reg)
        .map((w) => w.text)
        .join(""),
    ).toBe("말 [숨김]");
    const c1 = maskStream(marked.held, [{ rowId: "r2", index: 0, raw: `${late.slice(9)} 끝` }], true, reg);
    expect(c1.writes.map((w) => w.text).join("")).toBe("말 [숨김] 끝");
    expect(c1.held.parts).toEqual([]);
    // Stored side of a value registered across the split: masked in the stored words too.
    const seam = "zzSYNTHseamUnit273";
    const d0 = maskStream(undefined, [{ rowId: "r1", index: 0, raw: "x" }], false, reg);
    d0.held.parts[0]!.raw = seam.slice(4);
    reg.add(seam);
    expect(maskMeeting(["저장 ", seam.slice(0, 4)], d0.held, reg).stored).toEqual(["저장 ", "[숨김]"]);
  });

  it("knownMasks `all`: windows overlapping by HOLD are never less masked than the whole text (self-overlapping values)", () => {
    const reg = new KnownSecrets();
    const b = "ABCDEFGHIJKLMNOPQRSTUVWX";
    reg.add(b + b);
    const covered = (n: number, ranges: [number, number][]) => {
      const c = new Uint8Array(n);
      for (const [x, y] of ranges) c.fill(1, x, y);
      return c;
    };
    /** Splits where windows (as `maskStream` cuts them) leave a character plain that the whole text masks. */
    const leaks = (text: string, all: boolean) => {
      const whole = covered(text.length, knownMasks(text, { tail: true, registry: reg }));
      let n = 0;
      for (let split = 1; split < text.length; split++) {
        // Window 1: the text up to `split` (its ranges over the held part are kept with the held words); window 2:
        // from HOLD before `split` (the held words) to the end.
        const w1 = knownMasks(text.slice(0, split), { tail: true, all, registry: reg });
        const from = Math.max(0, split - HOLD);
        const w2 = knownMasks(text.slice(from), { tail: true, all, registry: reg });
        const c = covered(text.length, [
          ...w1.map(([x, y]): [number, number] => [x, Math.min(y, split)]),
          ...w2.map(([x, y]): [number, number] => [x + from, y + from]),
        ]);
        if (whole.some((v, k) => v === 1 && c[k] === 0)) n++;
      }
      return n;
    };
    const texts = [`${b.repeat(8)}끝`, `말${b.repeat(10)}다`, `${b.repeat(3)}가${b.repeat(6)}`, b.repeat(12)];
    for (const text of texts) expect(leaks(text, true), text).toBe(0);
    // Without `all` (each search after the occurrence before) a window starting between occurrences leaves some.
    expect(texts.some((text) => leaks(text, false) > 0)).toBe(true);
    // The default, for every other caller, is unchanged.
    expect(knownMasks(b.repeat(4), { registry: reg })).toEqual([[0, 96]]);
    expect(knownMasks(`${b.repeat(3)}끝`, { tail: false, registry: reg })).toEqual([[0, 48]]);
    expect(knownMasks(`${b.repeat(3)}끝`, { tail: false, all: true, registry: reg })).toEqual([[0, 72]]);
  });

  it("the newest words are held back in memory: not stored, shown masked (liveTail)", async () => {
    const value = "zzSYNTHliveTail273value";
    knownSecrets.add(value);
    const t = await start({ script: { texts: { 100: `제 번호는 ${value}` } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect(JSON.stringify(t.app.meetings!.pieces(id))).not.toContain("번호");
    const tr = await t.transcript(id);
    expect(tr.liveTail).toEqual([{ seq: 1, index: 0, text: "제 번호는 [숨김]" }]);
    await t.finish(m, 1);
    await t.idle();
    expect(t.app.meetings!.pieces(id)[0]!.segments![0]!.text).toBe("제 번호는 [숨김]");
    expect((await t.transcript(id)).liveTail).toEqual([]);
  });

  it("a continuation after a rescrub of a whole occurrence and a prefix is masked in the next piece", async () => {
    const left = "R3ExampleFront";
    const right = "LastPortion273";
    const t = await start({
      script: { texts: { 100: `${left}${right} / ${left}`, 101: right, 200: " agenda" } },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    knownSecrets.add(left + right);
    await t.app.storedRescrub!.idle();
    const texts = () => t.app.meetings!.pieces(id).flatMap((p) => (p.segments ?? []).map((s) => s.text));
    expect(texts().join("")).not.toContain(left);
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    expect(texts().join("")).not.toContain(right);
    expect((await t.segments(id)).map((s) => s.text).join("")).not.toContain(right);
  });

  it("a secret registered before, split at a piece another rescrub changed, stays hidden", async () => {
    const left = "FrontOfExample273";
    const right = "EndSample273";
    const other = "SeparateLateSample273";
    knownSecrets.add(left + right);
    const t = await start({ script: { texts: { 100: `${other} / ${left}`, 101: right, 200: " agenda" } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    knownSecrets.add(other);
    await t.app.storedRescrub!.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    expect(JSON.stringify(t.app.meetings!.pieces(id))).not.toContain(right);
    expect(JSON.stringify(await t.transcript(id))).not.toContain(right);
  });

  it("a prefix alone is masked when its secret is registered, and the page gets the change", async () => {
    const prefix = "NewPartialWord273";
    const tail = "RestOfExample";
    const t = await start({ script: { texts: { 100: prefix } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    knownSecrets.add(prefix + tail);
    await t.app.storedRescrub!.idle();
    // Held back (the last 64 characters): never stored plain; the next read shows it masked (`liveTail`).
    expect(JSON.stringify(t.app.meetings!.pieces(id))).not.toContain(prefix);
    const tr = await t.transcript(id);
    expect(JSON.stringify(tr)).not.toContain(prefix);
    expect(tr.liveTail?.map((l) => l.text)).toEqual(["[숨김]"]);
  });

  it("a value stored before it is registered is masked by the rescrub, and the page gets the change", async () => {
    const filler = "앞에서 오래 이야기한 내용이에요. ".repeat(5);
    const prefix = "StoredPartialWord273";
    const t = await start({
      script: { texts: { 100: `${filler}${prefix} 그리고 ${"말".repeat(HOLD + 6)}` } },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect(JSON.stringify(t.app.meetings!.pieces(id))).toContain(prefix);
    const since = (await t.view(id)).version;
    // The value it began — only its beginning was said, then something else.
    knownSecrets.add(`${prefix} 그리고`);
    await t.app.storedRescrub!.idle();
    expect(JSON.stringify(t.app.meetings!.pieces(id))).not.toContain(prefix);
    expect((await t.transcript(id, since)).pieces).toHaveLength(1);
  });

  it("a short beginning (under the cut-off minimum) before the cut is masked with the rest that follows", async () => {
    const value = "abQ7zzSYNTHshortsplit273";
    knownSecrets.add(value);
    // Only 4 characters before the cut: no cut-off mask at that piece's end, the next piece masks it.
    const t = await start({
      script: { texts: { 100: `말해요 ${value.slice(0, 4)}`, 101: value.slice(4), 200: "끝" } },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await t.finish(m, 2);
    await t.idle();
    const all = JSON.stringify(t.app.meetings!.pieces(id));
    expect(all).not.toContain(value.slice(4));
    expect(all).not.toContain(`말해요 ${value.slice(0, 4)}`);
    expect(all).toContain("말해요 [숨김]");
  });

  it("the recorded time excludes the time spent on the last speaker step", async () => {
    const s = scripted();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const runner: AudioRunner = {
      ...s.runner,
      async diarize(job, sig) {
        enter();
        await gate;
        return s.runner.diarize(job, sig);
      },
    };
    const t = await start({ runner });
    const m = await t.create();
    const id = m.conversation.id;
    t.clock.t += 30_000;
    await t.upload(m, 1, piece(SPEECH(100)));
    await entered;
    await t.finish(m, 1);
    t.clock.t += 15_000;
    release();
    await t.idle();
    const v = await t.view(id);
    // `endedAt`: its last step done (45 s); the recording itself ended at 회의 종료 (30 s) — the length shown.
    expect([
      v.status,
      v.recordedSeconds,
      v.endedAt! - v.startedAt,
      v.recordingEndedAt! - v.startedAt,
    ]).toEqual(["ended", 30, 45_000, 30_000]);
  });

  it("after one failed speaker window the next one labels the stretch it left", async () => {
    const s = scripted();
    let attempted = 0;
    const runner: AudioRunner = {
      ...s.runner,
      async diarize(job, sig) {
        return ++attempted === 1 ? { ok: false, code: "audio_failed" } : s.runner.diarize(job, sig);
      },
    };
    const t = await start({ runner });
    const m = await t.create();
    const id = m.conversation.id;
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(100)));
      await t.idle();
    }
    expect(attempted).toBe(2);
    // As shown (stored and held words): piece 1's words, then its tail carried into piece 2's unit.
    const segs = await t.segments(id);
    expect(segs.slice(0, 2).map((x) => x.text)).toEqual(["말100", "말101"]);
    expect(segs.slice(0, 2).map((x) => x.speaker !== null)).toEqual([true, true]);
  });

  it("pending and the pieces awaited come from one reading: 회의 종료 before the last piece is in", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    await t.finish(m, 1);
    await t.idle();
    const v = await t.view(id);
    // Nothing to run yet, one piece to come — two numbers, shown apart (review r4).
    expect([v.status, v.pieces.pending, v.pieces.waiting]).toEqual(["finishing", 0, 1]);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const after = await t.view(id);
    expect([after.status, after.pieces.pending, after.pieces.waiting]).toEqual(["ended", 0, 0]);
  });
});

/**
 * Review round 4 of PR #274 and replan 2 (Codex's comparison tests, ported). The reference: what is stored and shown
 * is at least as masked as `knownMasks` (with `tail`) over the meeting's whole words joined. While recording, the
 * last 64 characters are held back (shown masked, not stored); 회의 종료 stores them.
 */
describe("review r4 contracts (replan 2)", () => {
  const placeholder = "[숨김]";
  async function snapshot(t: Awaited<ReturnType<typeof start>>, id: string) {
    const db = t.app
      .meetings!.pieces(id)
      .flatMap((p) => p.segments ?? [])
      .map((x) => x.text)
      .join("");
    const api = (await t.segments(id)).map((x) => x.text).join("");
    return { db, api };
  }
  function registered(v: string) {
    knownSecrets.add(v);
    closers.push(() => knownSecrets.remove(v));
  }
  /** 회의 종료 with the last piece's number: everything stored. */
  async function finishAll(t: Awaited<ReturnType<typeof start>>, m: CreateMeetingResponse, last: number) {
    expect((await t.finish(m, last)).statusCode).toBe(200);
    await t.idle();
  }

  it("another credential with the same already masked prefix, registered before the continuation", async () => {
    const prefix = "ExampleVendorKey";
    const suffix = "CredentialTwo";
    registered(`${prefix}CredentialOne`);
    const t = await start({ script: { texts: { 100: `내용 ${prefix}`, 101: suffix, 200: " 완료" } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    registered(prefix + suffix);
    await t.app.storedRescrub!.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const expected = `내용 ${placeholder}완료`;
    expect((await snapshot(t, id)).api).toBe(expected);
    await finishAll(t, m, 2);
    expect(await snapshot(t, id)).toEqual({ db: `${expected}말201`, api: `${expected}말201` });
  });

  it("a partly masked short prefix loses its remaining clear characters when continued", async () => {
    registered("ExampleAlphaXYZ");
    registered("XYZabcExampleOmega");
    const t = await start({
      script: { texts: { 100: "내용 ExampleAlphaXYZabc", 101: "ExampleOmega", 200: " 완료" } },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    expect((await snapshot(t, id)).api).not.toContain("abc");
    await finishAll(t, m, 2);
    const o = await snapshot(t, id);
    expect([o.db.includes("abc"), o.api.includes("abc")]).toEqual([false, false]);
  });

  it("all 65 registered values sharing a prefix can continue", async () => {
    const prefix = "SharedExampleKey";
    for (let i = 0; i < 65; i++) registered(`${prefix}Product${i.toString().padStart(2, "0")}`);
    const t = await start({ script: { texts: { 100: `내용 ${prefix}`, 101: "Product64", 200: " 완료" } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await finishAll(t, m, 2);
    const o = await snapshot(t, id);
    expect([o.db.includes("Product64"), o.api.includes("Product64")]).toEqual([false, false]);
  });

  it("a cut-off prefix at the end of speech, said across one boundary, is masked", async () => {
    registered("FirstPortionExampleMiddleUnsaid");
    const t = await start({ script: { texts: { 100: "내용 FirstPortion", 101: "ExampleMiddle" } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.finish(m, 2);
    await t.upload(m, 2, piece([[0, 30_000]]));
    await t.idle();
    const expected = `내용 ${placeholder}`;
    expect(await snapshot(t, id)).toEqual({ db: expected, api: expected });
  });

  it("a value registered during the second transcription is never stored plain", async () => {
    const prefix = "WindowRegistration";
    const suffix = "RemainingPortion";
    const s = scripted({ texts: { 100: `내용 ${prefix}`, 101: suffix, 200: " 완료" } });
    let calls = 0;
    const t = await start({
      runner: {
        ...s.runner,
        async transcribe(job, signal) {
          const result = await s.runner.transcribe(job, signal);
          if (++calls === 2) registered(prefix + suffix);
          return result;
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const now = await snapshot(t, id);
    await t.app.storedRescrub!.idle();
    await finishAll(t, m, 2);
    const later = await snapshot(t, id);
    expect([now.db, now.api, later.db, later.api].some((x) => x.includes(prefix + suffix))).toBe(false);
    expect([now.db, now.api, later.db, later.api].some((x) => x.includes(suffix))).toBe(false);
  });

  it("a long value inside one unit and the held words is masked; the 64-character limit is said in the scope", async () => {
    const value = `zzSYNTH${"L".repeat(100)}273`;
    registered(value);
    const t = await start({
      script: { texts: { 100: `앞 ${value.slice(0, 60)}`, 101: value.slice(60), 200: "끝" } },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await finishAll(t, m, 2);
    const o = await snapshot(t, id);
    expect([o.db.includes("LLLL"), o.api.includes("LLLL")]).toEqual([false, false]);
  });

  it("a value registered while recording, split between the stored words and the held ones, is masked on both sides", async () => {
    const value = "zzSYNTHseam273value!";
    expect(value).toHaveLength(20);
    // 100 + 20 + (HOLD - 16) characters: the last HOLD held — the value's first 4 characters stored, the rest held.
    const text = `${"가".repeat(100)}${value}${"나".repeat(HOLD - 16)}`;
    const t = await start({ script: { texts: { 100: text } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const stored = () => t.app.meetings!.pieces(id)[0]!.segments![0]!.text;
    expect(stored()).toBe(`${"가".repeat(100)}${value.slice(0, 4)}`);
    registered(value);
    await t.app.storedRescrub!.idle();
    expect(stored()).toBe(`${"가".repeat(100)}${placeholder}`);
    expect((await snapshot(t, id)).api).toBe(`${"가".repeat(100)}${placeholder}${"나".repeat(HOLD - 16)}`);
    await finishAll(t, m, 1);
    expect(stored()).toBe(`${"가".repeat(100)}${placeholder}${"나".repeat(HOLD - 16)}`);
  });

  it("a missing last upload is awaited, with no processing step", async () => {
    const t = await start();
    const m = await t.create();
    await t.finish(m, 1);
    await t.idle();
    const v = await t.view(m.conversation.id);
    expect([v.pieces.pending, v.pieces.waiting]).toEqual([0, 1]);
  });

  it("endedAt is when processing completed; the recording's own length stays fixed while it finishes", async () => {
    const s = scripted();
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const t = await start({
      runner: {
        ...s.runner,
        async diarize(job, signal) {
          enter();
          await gate;
          return s.runner.diarize(job, signal);
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    t.clock.t += 30_000;
    await t.upload(m, 1, piece(SPEECH(100)));
    await entered;
    await t.finish(m, 1);
    t.clock.t += 15_000;
    const during = await t.view(id);
    release();
    await t.idle();
    const after = await t.view(id);
    expect([during.status, during.recordingEndedAt! - during.startedAt, during.endedAt]).toEqual([
      "finishing",
      30_000,
      null,
    ]);
    expect([
      after.recordedSeconds,
      after.endedAt! - after.startedAt,
      after.recordingEndedAt! - after.startedAt,
    ]).toEqual([30, 45_000, 30_000]);
  });
});

/**
 * Review round 5 of PR #274 (Codex's comparison, contract and follow-up tests, ported; the lengths that were 64 are
 * `HOLD` now — 128 UTF-16 units). The oracle: `knownMasks` with `tail` over the whole raw text (reference 1), or over
 * the stored words and the held ones for a value registered later (reference 2).
 */
describe("review r5 contracts (locked reference)", () => {
  function register(value: string) {
    knownSecrets.add(value);
    closers.push(() => knownSecrets.remove(value));
  }
  function oracle(raw: string, values: string[]) {
    const reg = new KnownSecrets();
    for (const v of values) reg.add(v);
    let at = 0;
    let masked = "";
    for (const [a, b] of knownMasks(raw, { tail: true, registry: reg })) {
      masked += `${raw.slice(at, a)}[숨김]`;
      at = b;
    }
    return masked + raw.slice(at);
  }
  /** What is stored while recording: all but the last `HOLD` units. */
  const cut = (raw: string) => raw.slice(0, Math.max(0, raw.length - HOLD));
  async function observation(t: Awaited<ReturnType<typeof start>>, id: string) {
    const db = t.app
      .meetings!.pieces(id)
      .flatMap((p) => p.segments ?? [])
      .map((x) => x.text)
      .join("");
    const api = (await t.segments(id)).map((x) => x.text).join("");
    return { db, api };
  }
  const late = "DemoSeamRegistration";
  async function lateCase() {
    // Its first 4 characters stored, the rest held: `HOLD` units after them.
    const raw = "가".repeat(15) + late + "나".repeat(HOLD - (late.length - 4));
    const t = await start({ script: { texts: { 100: raw } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.storedRescrub!.idle();
    expect(t.app.meetings!.pieces(id)[0]!.segments![0]!.text.endsWith("Demo")).toBe(true);
    register(late);
    return { t, m, id, raw, expected: oracle(raw, [late]) };
  }

  it("P1-2: a read right after registration masks the stored beginning and the held rest", async () => {
    const { t, id, expected } = await lateCase();
    const now = await observation(t, id);
    expect(now.db).not.toContain("Demo");
    await t.app.storedRescrub!.idle();
    const settled = await observation(t, id);
    expect([now.api, settled.api]).toEqual([expected, expected]);
  });

  it("P1-2: a stop right after registration (before the rescrub) stores the whole reference", async () => {
    const { t, id, expected } = await lateCase();
    const stop = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    expect(stop.statusCode, stop.body).toBe(200);
    await t.app.storedRescrub!.idle();
    expect(await observation(t, id)).toEqual({ db: expected, api: expected });
  });

  it("P1-1: one 48-character value said twice in a row stays masked", async () => {
    const b = "ABCDEFGHIJKLMNOPQRSTUVWX";
    const value = b + b;
    const a = value + b;
    const end = `완료${"다".repeat(HOLD + 6)}`;
    register(value);
    const t = await start({ script: { texts: { 100: a, 101: b, 200: end } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const now = await observation(t, id);
    await t.finish(m, 2);
    await t.idle();
    const settled = await observation(t, id);
    expect(oracle(a + b + end, [value])).toBe(`[숨김]${end}`);
    for (const actual of [now.db, now.api, settled.db, settled.api]) expect(actual).not.toMatch(/[A-X]/);
  });

  it("P2: an exact 64-code-point value (surrogate pairs included) split at a piece boundary is covered", async () => {
    const base = "𠮷野家𠮷原𠮷田𠮷山𠮷川𠮷井";
    const lead = base + "a".repeat(60 - Array.from(base).length);
    const value = `${lead}ZQwX`;
    expect(Array.from(value)).toHaveLength(64);
    register(value);
    const t = await start({ script: { texts: { 100: lead, 101: "ZQwX", 200: "완료" } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    const now = await observation(t, id);
    await t.finish(m, 2);
    await t.idle();
    const settled = await observation(t, id);
    const expected = oracle(`${value}완료`, [value]);
    expect([now.api, settled.db, settled.api]).toEqual([expected, `${expected}말201`, `${expected}말201`]);
  });

  it("P2: the held split never cuts a surrogate pair", () => {
    // 128 units of pairs kept whole; a split that would fall inside a pair keeps one unit more.
    const astral = "𠮷".repeat(HOLD);
    const at = holdSplit(`a${astral}`);
    expect([at, `a${astral}`.length - at]).toEqual([HOLD * 2 + 1 - HOLD, HOLD]);
    const shifted = `ab${"𠮷".repeat(HOLD)}`.slice(1);
    const k2 = holdSplit(`x${shifted}`);
    expect(`x${shifted}`.charCodeAt(k2) >= 0xdc00 && `x${shifted}`.charCodeAt(k2) <= 0xdfff).toBe(false);
    const odd = `ab${"𠮷".repeat(HOLD / 2)}`;
    const k = holdSplit(odd);
    const c = odd.charCodeAt(k);
    expect(c >= 0xdc00 && c <= 0xdfff).toBe(false);
  });

  it("P3: a store that rolls back keeps the words held before; the stop stores them", async () => {
    const old = "이전 회의 발언이 남아야 합니다";
    const t = await start({ script: { texts: { 100: old, 101: "계속", 200: "가".repeat(96) } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect((await observation(t, id)).api).toBe(old);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER fail_accounting BEFORE UPDATE OF recorded_ms ON meetings BEGIN SELECT RAISE(ABORT,'test accounting failure'); END",
    );
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    expect((await t.view(id)).status).toBe("stopped");
    expect(await observation(t, id)).toEqual({ db: old, api: old });
  });

  it("P3: a stop that rolls back keeps the transcript; the next stop stores it", async () => {
    const old = "이미 받아쓴 내용입니다";
    const t = await start({ script: { texts: { 100: old } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    t.db.$client.exec(
      "CREATE TEMP TRIGGER fail_stop BEFORE UPDATE OF status ON meetings WHEN NEW.status='stopped' BEGIN SELECT RAISE(ABORT,'test stop failure'); END",
    );
    const stop = () => t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    expect((await stop()).statusCode).toBe(500);
    t.db.$client.exec("DROP TRIGGER fail_stop");
    const now = await observation(t, id);
    expect((await stop()).statusCode).toBe(200);
    const settled = await observation(t, id);
    expect([now.api, settled.db, settled.api]).toEqual([old, old, old]);
  });

  type Case = { name: string; early: string[]; late?: string; during?: boolean; a: string; b: string };
  const pre = "앞".repeat(HOLD + 22);
  const end = "후".repeat(HOLD + 30);
  const shared = "ExampleVendorKey";
  const cases: Case[] = [
    {
      name: "common prefix",
      early: [`${shared}CredentialOne`],
      late: `${shared}CredentialTwo`,
      a: shared,
      b: "CredentialTwo",
    },
    {
      name: "registration during store",
      early: [],
      late: "WindowRegistrationRemainingPortion",
      during: true,
      a: "WindowRegistration",
      b: "RemainingPortion",
    },
    {
      name: "65 candidates",
      early: Array.from({ length: 65 }, (_, i) => `SharedExampleKeyProduct${String(i).padStart(2, "0")}`),
      a: "SharedExampleKey",
      b: "Product64",
    },
    {
      name: "partial overlap",
      early: ["ExampleAlphaXYZ", "XYZabcExampleOmega"],
      a: "ExampleAlphaXYZabc",
      b: "ExampleOmega",
    },
  ];
  for (const c of cases)
    it(`stored words while recording, the live API and the final rows vs the whole reference: ${c.name}`, async () => {
      for (const value of c.early) register(value);
      const s = scripted({ texts: { 100: pre + c.a, 101: c.b, 200: end } });
      let calls = 0;
      const t = await start({
        runner: {
          ...s.runner,
          async transcribe(job, sig) {
            const result = await s.runner.transcribe(job, sig);
            if (++calls === 2 && c.during) register(c.late!);
            return result;
          },
        },
      });
      const m = await t.create();
      const id = m.conversation.id;
      await t.upload(m, 1, piece(SPEECH(100)));
      await t.idle();
      let snap = await observation(t, id);
      expect(snap.api).toBe(oracle(pre + c.a, c.early));
      expect(snap.db).toBe(cut(pre + c.a));
      if (c.late && !c.during) {
        register(c.late);
        await t.app.storedRescrub!.idle();
      }
      await t.upload(m, 2, piece(SPEECH(200)));
      await t.idle();
      const values = c.late ? [...c.early, c.late] : c.early;
      const expected = oracle(pre + c.a + c.b + end, values);
      snap = await observation(t, id);
      expect(snap.db).toBe(expected.slice(0, -HOLD));
      expect(snap.api).toBe(expected);
      await t.finish(m, 2);
      await t.idle();
      const complete = oracle(`${pre + c.a + c.b + end}말201`, values);
      expect(await observation(t, id)).toEqual({ db: complete, api: complete });
    });

  it("a cut-off tail across pieces: the stored words, liveTail, and after 회의 종료", async () => {
    const value = "FirstPortionExampleMiddleUnsaid";
    const a = `${pre}FirstPortion`;
    const b = "ExampleMiddle";
    register(value);
    const t = await start({ script: { texts: { 100: a, 101: b } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.upload(m, 2, piece([[0, 30_000]]));
    await t.idle();
    const expected = oracle(a + b, [value]);
    expect(await observation(t, id)).toEqual({ db: cut(a + b), api: expected });
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.idle();
    expect(await observation(t, id)).toEqual({ db: expected, api: expected });
  });

  it("two stored rows change version together; a held-only registration comes with liveTail, unversioned", async () => {
    // (Values of their own: the registry is the process's, and other tests' values stay registered.)
    const a = "sampleVersionR5C273";
    const b = "sampleVersionR5D273";
    const npw = "NewPartialWordR5x273";
    const t = await start({ script: { texts: { 100: a, 101: b, 200: "후".repeat(HOLD + 80) + npw } } });
    const m = await t.create();
    const id = m.conversation.id;
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    const v = (await t.view(id)).version;
    register(a + b);
    await t.app.storedRescrub!.idle();
    const updated = await t.transcript(id, v);
    expect(updated.pieces.map((p) => p.seq)).toEqual([1, 2]);
    register(`${npw}RestOfExample`);
    await t.app.storedRescrub!.idle();
    const delta = await t.transcript(id, updated.version);
    expect(delta.version).toBe(updated.version);
    expect(delta.pieces).toEqual([]);
    expect(delta.liveTail?.map((l) => l.text).join("")).toBe(`${"후".repeat(HOLD - npw.length)}[숨김]`);
  });

  it("a 64-character literal said across three units matches the whole text at each upload", async () => {
    const value = `${"Code1234".repeat(7)}GoodTail`;
    expect(value.length).toBe(64);
    register(value);
    const t = await start({
      script: {
        texts: {
          100: pre + value.slice(0, 5),
          101: value.slice(5, 18),
          200: value.slice(18, 40),
          201: value.slice(40),
          300: end,
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    for (const [seq, raw] of [
      [1, pre + value.slice(0, 5)],
      [2, pre + value.slice(0, 40)],
      [3, pre + value + end],
    ] as const) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
      const snap = await observation(t, id);
      expect(snap.api).toBe(oracle(raw, [value]));
      // Stored: all but the last HOLD units, masked with the whole joined text.
      expect(snap.db).toBe(seq < 3 ? cut(raw) : oracle(raw, [value]).slice(0, -HOLD));
    }
    await t.finish(m, 3);
    await t.idle();
    const full = oracle(`${pre + value + end}말301`, [value]);
    expect(await observation(t, id)).toEqual({ db: full, api: full });
  });

  it("P3: a 30-second recording whose last upload took 15 s shows 30 seconds once closed", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    t.clock.t += 30_000; // the microphone stopped
    t.clock.t += 15_000; // the browser's queue drains before 회의 종료
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.finish(m, 1);
    await t.idle();
    const v = await t.view(id);
    expect([v.recordedSeconds, v.recordingEndedAt! - v.startedAt, v.endedAt! - v.startedAt]).toEqual([
      30, 30_000, 45_000,
    ]);
  });

  it("not a defect (locked reference 2): a value registered later cannot be found under another value's mask", async () => {
    const old = "VendorKeyAlpha";
    const next = "AlphaExtraBeta";
    const raw = `${old}ExtraBeta${"다".repeat(HOLD + 6)}`;
    register(old);
    const t = await start({ script: { texts: { 100: raw } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    register(next);
    await t.app.storedRescrub!.idle();
    await t.finish(m, 1);
    await t.idle();
    // `Alpha` is under the first mask: as the rescrub of every table, the later value is not seen there.
    const o = await observation(t, id);
    expect(o.db.startsWith("[숨김]ExtraBeta")).toBe(true);
    expect(o.db).not.toContain(old);
  });
});

/**
 * Review round 6 of PR #274 and replan 3 (Codex's regression and mask tests, ported): a value registered while
 * recording is judged over the whole meeting (`maskMeeting`) — at registration, in the rescrub and at every read.
 */
describe("review r6 contracts (replan 3)", () => {
  function register(value: string) {
    knownSecrets.add(value);
    closers.push(() => knownSecrets.remove(value));
  }
  function oracle(raw: string, values: string[]) {
    const reg = new KnownSecrets();
    for (const v of values) reg.add(v);
    let at = 0;
    let masked = "";
    for (const [a, b] of knownMasks(raw, { tail: true, registry: reg })) {
      masked += `${raw.slice(at, a)}[숨김]`;
      at = b;
    }
    return masked + raw.slice(at);
  }
  async function observation(t: Awaited<ReturnType<typeof start>>, id: string) {
    const db = t.app
      .meetings!.pieces(id)
      .flatMap((p) => p.segments ?? [])
      .map((x) => x.text)
      .join("");
    const api = (await t.segments(id)).map((x) => x.text).join("");
    return { db, api };
  }

  it("a late registration covers its first occurrence even across the start of the stored words' last 128 units", async () => {
    const block = "ABCDEFGH";
    const value = block.repeat(2);
    const raw = `서두${block.repeat(4)}${"나".repeat(232)}`;
    const t = await start({ script: { texts: { 100: raw } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.storedRescrub!.idle();
    const before = await observation(t, id);
    expect(before.api).toBe(raw);
    expect(before.db).toContain(block.repeat(3));
    expect(oracle(raw, [value]).startsWith("서두[숨김]")).toBe(true);
    register(value);
    const immediate = await observation(t, id);
    await t.app.storedRescrub!.idle();
    const settled = await observation(t, id);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    const stopped = await observation(t, id);
    for (const v of [immediate.db, immediate.api, settled.db, settled.api, stopped.db, stopped.api])
      expect(v.startsWith("서두[숨김]")).toBe(true);
    expect(stopped.db).not.toContain(block);
  });

  it("an interrupted recording loses at most 128 UTF-16 units, never splitting a pair", async () => {
    const raw = `서두𠮷${"가".repeat(127)}`;
    const t = await start({ script: { texts: { 100: raw } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    expect((await observation(t, id)).api).toBe(raw);
    await t.app.close();
    closers.pop();
    const t2 = await start({ db: t.db, dataDir: t.dataDir, family: t.f });
    const stopped = await observation(t2, id);
    expect((await t2.view(id)).status).toBe("stopped");
    // The pair is stored whole (`서두𠮷`); 127 units were held and lost.
    expect(stopped.db).toBe("서두𠮷");
    expect(raw.length - stopped.db.length).toBeLessThanOrEqual(HOLD);
  });

  it("a write failure at registration stops the meeting; reads mask the value meanwhile", async () => {
    const value = "DemoSeamRegistrationR6";
    const raw = `서두${value}${"다".repeat(HOLD - (value.length - 4))}`;
    const t = await start({ script: { texts: { 100: raw } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.storedRescrub!.idle();
    t.db.$client.exec(
      "CREATE TEMP TRIGGER fail_registration BEFORE UPDATE OF segments ON meeting_pieces BEGIN SELECT RAISE(ABORT,'injected local write failure'); END",
    );
    register(value);
    t.db.$client.exec("DROP TRIGGER fail_registration");
    const now = await observation(t, id);
    expect(now.api).not.toContain(value.slice(0, 4));
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_storage_failed"]);
    const after = await observation(t, id);
    expect([after.db.includes(value), after.api.includes(value), after.db.startsWith("서두")]).toEqual([
      false,
      false,
      true,
    ]);
  });

  it("a closed recording's decoded length counts at once, while its words are still being transcribed", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const s = scripted();
    const t = await start({
      runner: {
        ...s.runner,
        async transcribe(job, signal) {
          enter();
          await gate;
          return s.runner.transcribe(job, signal);
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    t.clock.t += 30_000;
    await t.upload(m, 1, piece(SPEECH(100)));
    await entered;
    let during: MeetingView;
    try {
      await t.finish(m, 1);
      during = await t.view(id);
    } finally {
      release();
    }
    await t.idle();
    const after = await t.view(id);
    expect([during.recordedSeconds, during.recordingEndedAt! - during.startedAt]).toEqual([30, 30_000]);
    expect([after.recordedSeconds, after.recordingEndedAt! - after.startedAt]).toEqual([30, 30_000]);
  });

  it("knownMasks: the default equals `all: false`; `all` covers every literal occurrence", () => {
    const keys = ["bananana", "나다라마바사아자차", "𠮷野".repeat(6), "오후+3시 비밀번호", "ABAB".repeat(16)];
    const a = new KnownSecrets();
    for (const k of keys) a.add(k);
    let seed = 273;
    const pick = (n: number) => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) % n;
    const pool = [
      ...keys,
      ...keys.map((k) => k.slice(0, -2)),
      ...keys.map((k) => Buffer.from(k).toString("base64")),
      ...keys.map(encodeURIComponent),
      " 앞뒤 ",
      "anana",
      "ABAB",
      "\\u0123",
    ];
    for (let i = 0; i < 300; i++) {
      const s = Array.from({ length: 9 }, () => pool[pick(pool.length)]!).join("");
      for (const tail of [false, true]) {
        const before = knownMasks(s, { registry: a, tail });
        expect(knownMasks(s, { registry: a, tail, all: false })).toEqual(before);
        const every = knownMasks(s, { registry: a, tail, all: true });
        for (const [l, r] of before) expect(every.some(([x, y]) => x <= l && y >= r)).toBe(true);
        for (const k of keys)
          for (let j = s.indexOf(k); j >= 0; j = s.indexOf(k, j + 1))
            expect(every.some(([x, y]) => x <= j && y >= j + k.length)).toBe(true);
      }
    }
  });

  it("every cut of a 64-astral-code-point value stays masked, the live tail included", () => {
    const key = Array.from({ length: 64 }, (_, i) => String.fromCodePoint(0x20000 + i)).join("");
    const r = new KnownSecrets();
    r.add(key);
    for (let i = 1; i <= 63; i++) {
      const head = maskStream(
        undefined,
        [{ rowId: "0", index: 0, raw: "앞".repeat(140) + key.slice(0, i * 2) }],
        false,
        r,
      );
      const second = maskStream(
        head.held,
        [{ rowId: "1", index: 0, raw: key.slice(i * 2) + "뒤".repeat(140) }],
        false,
        r,
      );
      const stored = [...head.writes, ...second.writes].map((w) => w.text).join("");
      expect(stored).toBe(`${"앞".repeat(140)}[숨김]${"뒤".repeat(12)}`);
      const expected = stored + "뒤".repeat(128);
      expect(
        stored +
          renderHeld(second.held, r)
            .map((w) => w.text)
            .join(""),
      ).toBe(expected);
      expect(
        stored +
          maskStream(second.held, [], true, r)
            .writes.map((w) => w.text)
            .join(""),
      ).toBe(expected);
    }
  });

  it("knownMasks `all` stays linear: a self-repeating value in ~30k characters, ×8 costs about ×8", () => {
    const count = (m: number, n: number, all: boolean) => {
      const reg = new KnownSecrets();
      reg.add("A".repeat(m));
      reg.matcher();
      const s = "A".repeat(n);
      let out: [number, number][] = [];
      const work = meterWork(() => {
        out = knownMasks(s, { all, registry: reg });
      });
      expect(out).toEqual([[0, n]]);
      return work;
    };
    for (const all of [false, true]) {
      const fixed = [4096, 32_768].map((n) => count(64, n, all));
      const scaled = [2048, 16_384].map((n) => count(n, n * 2, all));
      const within = [100, 800].map((n) => count(n, n * 2, all));
      expect(fixed[1]! / fixed[0]!).toBeLessThan(10);
      expect(scaled[1]! / scaled[0]!).toBeLessThan(10);
      expect(within[1]! / within[0]!).toBeLessThan(10);
    }
    // A meeting-sized text (~30k characters) of speech and a self-repeating value said many times.
    const b = "ABCDEFGHIJKLMNOPQRSTUVWX";
    const reg = new KnownSecrets();
    reg.add(b + b);
    reg.matcher();
    const text = (k: number) => Array.from({ length: k }, (_, i) => `발언 ${i} ${b.repeat(3)} `).join("");
    const w1 = meterWork(() => void knownMasks(text(380), { all: true, tail: true, registry: reg }));
    const w8 = meterWork(() => void knownMasks(text(380 * 8), { all: true, tail: true, registry: reg }));
    expect(text(380).length).toBeGreaterThan(29_000);
    expect(w8 / w1).toBeLessThan(10);
  });

  it("a read of a two-hour transcript (masked whole at every read) is cheap", async () => {
    const value = "zzSYNTHtwohour273value";
    register(value);
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    // 240 pieces of 30 s, ten segments each: about 36 000 characters.
    const words = "회의에서 오간 평범한 문장이에요 ";
    t.db.$client.transaction(() => {
      for (let seq = 1; seq <= 240; seq++)
        t.db
          .insert(meetingPieces)
          .values({
            id: crypto.randomUUID(),
            meetingId: id,
            seq,
            status: "done",
            offsetMs: (seq - 1) * 30_000,
            durationMs: 30_000,
            segments: Array.from({ length: 10 }, (_, k) => ({
              start: (seq - 1) * 30_000 + k * 3000,
              end: (seq - 1) * 30_000 + k * 3000 + 2900,
              text: seq === 120 && k === 5 ? `키 ${value}` : words,
              speaker: k % 3,
            })),
            updatedAt: 1,
          })
          .run();
    })();
    const read = () => t.app.meetings!.transcript(id)!;
    expect(
      read()
        .pieces.flatMap((p) => p.segments.map((x) => x.text))
        .join("").length,
    ).toBeGreaterThan(35_000);
    expect(JSON.stringify(read())).not.toContain(value);
    // Linear in the transcript (a deterministic count — the machine may be busy): the second hour costs about what
    // the first did.
    const texts = t.app
      .meetings!.pieces(id)
      .flatMap((p) => p.segments ?? [])
      .map((x) => x.text);
    const w1 = meterWork(() => void maskMeeting(texts.slice(0, texts.length / 2), undefined));
    const w2 = meterWork(() => void maskMeeting(texts, undefined));
    expect(w2 / w1).toBeLessThan(2.5);
    // And, loosely, far under the page's 3 s polling (measured about 6 ms here, under load).
    read();
    const t0 = performance.now();
    for (let i = 0; i < 5; i++) read();
    expect((performance.now() - t0) / 5).toBeLessThan(1000);
  });
});

/** Review round 7 of PR #274 (Codex's tests, ported). */
describe("review r7 contracts", () => {
  function register(value: string) {
    knownSecrets.add(value);
    closers.push(() => knownSecrets.remove(value));
  }
  async function observation(t: Awaited<ReturnType<typeof start>>, id: string) {
    const db = t.app
      .meetings!.pieces(id)
      .flatMap((p) => p.segments ?? [])
      .map((x) => x.text)
      .join("");
    const api = (await t.segments(id)).map((x) => x.text).join("");
    return { db, api };
  }

  it("P2: a value registered in earlier, stored speech leaves neither the rows nor the WAL / database file", async () => {
    const { openDb, runMigrations } = await import("../src/db/client.js");
    const file = path.join(tmp(), "test.sqlite");
    const db = openDb(file);
    runMigrations(db);
    closers.push(() => db.$client.close());
    const key = "SampleMeetingR7TokenWal";
    const raw = `서두 ${key} 마침${"가".repeat(350)}`;
    const t = await start({ db, script: { texts: { 100: raw } } });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.storedRescrub!.idle();
    const disk = () =>
      [file, `${file}-wal`].map((p) => fs.existsSync(p) && fs.readFileSync(p).includes(Buffer.from(key)));
    expect((await observation(t, id)).db).toContain(key);
    expect(disk().includes(true)).toBe(true);
    register(key);
    // The synchronous step masked the rows at once, and asked for the clean-up in the same transaction.
    expect((await observation(t, id)).db).not.toContain(key);
    expect(
      t.db.$client.prepare("select value from settings where key = 'secrets.file_cleanup_pending'").get(),
    ).toBeTruthy();
    await t.app.storedRescrub!.idle();
    const settled = await observation(t, id);
    expect([settled.db.includes(key), settled.api.includes(key)]).toEqual([false, false]);
    expect(disk()).toEqual([false, false]);
  });

  it("P3: a registration write that fails while a piece is being transcribed stops intake and that piece's storing", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const value = "SampleMeetingR7TokenStop";
    const first = `앞 ${value} 끝${"가".repeat(300)}`;
    const s = scripted({ texts: { 100: first, 200: "다음 발언", 300: "추가 조각" } });
    let count = 0;
    const t = await start({
      runner: {
        ...s.runner,
        async transcribe(job, signal) {
          if (++count === 2) {
            enter();
            await gate;
          }
          return s.runner.transcribe(job, signal);
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.storedRescrub!.idle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await entered;
    let putCode: number;
    try {
      t.db.$client.exec(
        "CREATE TEMP TRIGGER fail_reg BEFORE UPDATE OF segments ON meeting_pieces BEGIN SELECT RAISE(ABORT,'local write failure'); END",
      );
      register(value);
      t.db.$client.exec("DROP TRIGGER fail_reg");
      await new Promise<void>((r) => setImmediate(r));
      putCode = (await t.put(id, 3, piece(SPEECH(300)), { session: m.recorderSession })).statusCode;
    } finally {
      release();
    }
    await t.idle();
    const v = await t.view(id);
    const result = await observation(t, id);
    expect([v.status, v.errorCode, putCode, result.api.includes("다음 발언")]).toEqual([
      "stopped",
      "meeting_storage_failed",
      409,
      false,
    ]);
    expect(result.api.startsWith("앞 [숨김]")).toBe(true);
    expect(result.db).not.toContain(value);
  });

  it("P3: masks found at registration survive its failed write while a later transcription runs", async () => {
    let enter!: () => void;
    let release!: () => void;
    let calls = 0;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    const block = "ABCDEFGH";
    const key = block.repeat(2);
    const raw = `서두${block.repeat(3)}${"나".repeat(112)}`;
    const s = scripted({ texts: { 100: raw, 200: "다".repeat(180) } });
    const t = await start({
      runner: {
        ...s.runner,
        async transcribe(job, signal) {
          if (++calls === 2) {
            enter();
            await gate;
          }
          return s.runner.transcribe(job, signal);
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.app.storedRescrub!.idle();
    expect((await observation(t, id)).db).toBe(`서두${block}`);
    await t.upload(m, 2, piece(SPEECH(200)));
    await entered;
    try {
      t.db.$client.exec(
        "CREATE TEMP TRIGGER fail_registration BEFORE UPDATE OF segments ON meeting_pieces BEGIN SELECT RAISE(ABORT,'local write failure'); END",
      );
      register(key);
      t.db.$client.exec("DROP TRIGGER fail_registration");
      expect((await observation(t, id)).api.startsWith("서두[숨김]")).toBe(true);
    } finally {
      release();
    }
    await t.idle();
    await t.app.storedRescrub!.idle();
    const result = await observation(t, id);
    expect([result.db.startsWith("서두[숨김]"), result.api.startsWith("서두[숨김]")]).toEqual([true, true]);
    expect(result.db).not.toContain(block);
  });

  it("P3: a failure whose write is refused for a moment does not decode again: stopped next pass, its length kept", async () => {
    let enter!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((r) => (enter = r));
    const gate = new Promise<void>((r) => (release = r));
    let convert = 0;
    const s = scripted();
    const t = await start({
      runner: {
        ...s.runner,
        async convert(job, signal) {
          convert++;
          return s.runner.convert(job, signal);
        },
        async transcribe() {
          enter();
          await gate;
          return { ok: false, code: "audio_failed" } as const;
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, piece(SPEECH(100)));
    await entered;
    await t.finish(m, 1);
    const firstTick = t.app.meetings!.tick();
    t.db.$client.exec(
      "CREATE TEMP TRIGGER fail_status BEFORE UPDATE OF status ON meeting_pieces WHEN NEW.status='failed' BEGIN SELECT RAISE(ABORT,'temporary local write failure'); END",
    );
    release();
    await firstTick;
    expect(t.app.meetings!.pieces(id)[0]!.status).toBe("transcribing");
    t.db.$client.exec("DROP TRIGGER fail_status");
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.errorCode, v.recordedSeconds, convert]).toEqual([
      "stopped",
      "meeting_stt_failed",
      30,
      1,
    ]);
    expect(t.app.meetings!.pieces(id)[0]!.status).toBe("failed");
  });

  it("ten decoded pieces of 29.99 s give the ended meeting's length", async () => {
    const t = await start();
    const m = await t.create();
    const id = m.conversation.id;
    for (let seq = 1; seq <= 10; seq++) {
      t.clock.t += 30_000;
      await t.upload(
        m,
        seq,
        piece([
          [100, 28_600],
          [0, 400],
          [101, 990],
        ]),
      );
      await t.idle();
    }
    await t.finish(m, 10);
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.recordedSeconds]).toEqual(["ended", 299.9]);
  });

  it("P3: masking the whole meeting is linear in its segments, many separate masks included", () => {
    const key = "ABCDEFGH";
    const registry = new KnownSecrets();
    registry.add(key);
    registry.matcher();
    const held: Held = { parts: [{ rowId: "r", index: 0, raw: "꼬리" }], masks: [] };
    const one = (n: number) => {
      const texts = Array.from({ length: n }, () => `발언 ${key} 중. `);
      let result: { stored: string[] } | undefined;
      const work = meterWork(() => {
        result = maskMeeting(texts, held, registry);
      });
      expect(result!.stored.every((x) => x === "발언 [숨김] 중. ")).toBe(true);
      return work;
    };
    const a = one(256);
    const b = one(2048);
    expect(b / a).toBeLessThan(10);
  });

  it("r8: the length is final once every piece through lastSeq is decoded, while the last speaker step still runs", async () => {
    const script = scripted();
    let entered!: () => void;
    let release!: () => void;
    let enterPrev!: () => void;
    let releasePrev!: () => void;
    let count = 0;
    const started = new Promise<void>((r) => (entered = r));
    const gate = new Promise<void>((r) => (release = r));
    const prevStarted = new Promise<void>((r) => (enterPrev = r));
    const prevGate = new Promise<void>((r) => (releasePrev = r));
    let decodeTenth!: () => void;
    let tenthDecoding = false;
    const tenthGate = new Promise<void>((r) => (decodeTenth = r));
    let converts = 0;
    const t = await start({
      runner: {
        ...script.runner,
        async convert(job, signal) {
          if (++converts === 10) {
            tenthDecoding = true;
            await tenthGate;
          }
          return script.runner.convert(job, signal);
        },
        async diarize(job, signal) {
          if (++count === 9) {
            enterPrev();
            await prevGate;
          }
          if (count === 10) {
            entered();
            await gate;
          }
          return script.runner.diarize(job, signal);
        },
      },
    });
    const m = await t.create();
    const id = m.conversation.id;
    for (let i = 1; i <= 10; i++) {
      t.clock.t += 30_000;
      await t.upload(
        m,
        i,
        piece([
          [100, 28_600],
          [0, 400],
          [101, 990],
        ]),
      );
      if (i < 9) await t.idle();
      if (i === 9) await prevStarted;
    }
    const res = await t.finish(m, 10);
    expect(res.statusCode).toBe(200);
    releasePrev();
    // The last piece arrived but is not decoded yet: nothing waits, yet the length is not final.
    await vi.waitFor(() => expect(tenthDecoding).toBe(true));
    const before = await t.view(id);
    expect([before.status, before.pieces.waiting, before.lengthFinal]).toEqual(["finishing", 0, false]);
    decodeTenth();
    await started;
    try {
      const v = await t.view(id);
      expect([
        v.status,
        v.recordedSeconds,
        v.pieces.done,
        v.pieces.waiting,
        v.expectedLastSeq,
        v.pieces.pending,
        v.lengthFinal,
      ]).toEqual(["finishing", 299.9, 10, 0, 10, 1, true]);
    } finally {
      release();
    }
    await t.idle();
    const v = await t.view(id);
    expect([v.status, v.recordedSeconds, v.lengthFinal]).toEqual(["ended", 299.9, true]);
  });
});
