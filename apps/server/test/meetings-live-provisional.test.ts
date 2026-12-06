import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEETING_LIVE_AT_HEADER,
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  MEETING_SESSION_HEADER,
  type CreateMeetingResponse,
} from "@agentlee/shared";
import { meetingPieces, meetings } from "../src/db/schema.js";
import type { LiveAnswer, LiveWorkerFactory } from "../src/meetings/live-worker.js";
import { readWavPcm } from "../src/meetings/pcm.js";
import { writeAll } from "../src/meetings/service.js";
import { storagePaths } from "../src/storage/paths.js";
import { closers, piece, SPEECH, start, WRITE } from "./helpers/meeting-app.js";

afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * #286 provisional lines through the app: the live route's gates and limits (Q3), the scheduler sharing the meeting
 * slot (confirmed first, no queue, the piece-due guard, giving way — Q2), the worker's lifecycle (start, restart with
 * backoff, lines off after repeated failures — P1), confirmed commits replacing what they covered (Q4), and every
 * discard (Q8). The worker is a fake (no process, no model); the confirmed runner is the scripted one.
 */

const RATE = 16_000;

/** Speech-like PCM: 200 ms bursts of a 300 Hz tone, 100 ms of silence. */
function speech(ms: number, amp = 3000): Buffer {
  const n = Math.round((ms * RATE) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const k = i % 4800;
    const v = k < 3200 ? Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / RATE)) : 0;
    b.writeInt16LE(v, i * 2);
  }
  return b;
}

type Call = { gen: number; seconds: number; wav: string; existed: boolean };

/**
 * The provisional worker, scripted: each worker's start, each call's answer, and waits the test opens. A start or a call
 * that waits ends at once when its worker is stopped (its process group killed) — as the real one does.
 */
function fakeLive() {
  const st = {
    workers: [] as { gen: number; dir: string; up: boolean; stopped: boolean; exitedAt?: number }[],
    calls: [] as Call[],
    startOk: true,
    startGate: undefined as Promise<void> | undefined,
    callGate: undefined as Promise<void> | undefined,
    answer: undefined as ((n: number, seconds: number) => LiveAnswer) | undefined,
    /** A stop whose exit is not seen within the deadline: `exited()` waits for this. */
    exitGate: undefined as Promise<void> | undefined,
    /** A request that throws instead of answering (PR #293 r8: never expected of the real one). */
    rejects: false,
  };
  const factory: LiveWorkerFactory = ({ gen, dir }) => {
    const w: (typeof st.workers)[number] = { gen, dir, up: false, stopped: false };
    st.workers.push(w);
    let killed!: () => void;
    const kill = new Promise<void>((r) => (killed = r));
    const exitGate = st.exitGate;
    return {
      gen,
      async start() {
        if (st.startGate) await Promise.race([st.startGate, kill]);
        if (w.stopped) return false;
        w.up = st.startOk;
        return w.up;
      },
      async request(wav) {
        const pcm = readWavPcm(wav);
        const seconds = (pcm?.length ?? 0) / (RATE * 2);
        st.calls.push({ gen, seconds, wav, existed: !!pcm });
        if (st.callGate) await Promise.race([st.callGate, kill]);
        if (st.rejects) throw new Error("unexpected");
        if (w.stopped) return { ok: false, code: "exit" };
        const a = st.answer?.(st.calls.length, seconds) ?? {
          ok: true as const,
          secs: 0.5,
          segments: [{ start: 0, end: Math.max(0.5, seconds / 2), text: `잠정문장${st.calls.length}` }],
        };
        if (!a.ok && a.code !== "error") w.up = false;
        return a;
      },
      async stop() {
        w.up = false;
        w.stopped = true;
        killed();
        return exitGate ? "timeout" : "exited";
      },
      async exited() {
        if (exitGate) await exitGate;
        w.exitedAt ??= Date.now();
      },
      alive: () => w.up && !w.stopped,
    };
  };
  return { st, factory };
}

async function setup(o: Parameters<typeof start>[0] = {}) {
  const live = fakeLive();
  const t = await start({ liveWorker: live.factory, ...o });
  const svc = t.app.meetings!;
  const frame = (
    m: CreateMeetingResponse,
    seq: number,
    sample: number,
    body: Buffer | PassThrough,
    o2: {
      session?: string | undefined;
      cookie?: string;
      type?: string;
      headers?: Record<string, string>;
    } = {},
  ) =>
    t.app.inject({
      method: "PUT",
      url: `/api/meetings/${m.conversation.id}/live`,
      headers: {
        ...WRITE,
        cookie: o2.cookie ?? t.f.cookies.owner,
        "content-type": o2.type ?? "application/octet-stream",
        ...(o2.session === undefined && "session" in o2
          ? {}
          : { [MEETING_SESSION_HEADER]: o2.session ?? m.recorderSession }),
        [MEETING_LIVE_SEQ_HEADER]: String(seq),
        [MEETING_LIVE_SAMPLE_HEADER]: String(sample),
        // Its place in the stream: every piece exactly 30 s here (unless a test says otherwise).
        [MEETING_LIVE_AT_HEADER]: String((seq - 1) * 30 * RATE + sample),
        ...o2.headers,
      },
      payload: body,
    });
  /** `secs` seconds of speech of piece `seq` from second `from`, one-second frames, the clock a second on each. */
  const speak = async (m: CreateMeetingResponse, seq: number, from: number, secs: number) => {
    for (let k = 0; k < secs; k++) {
      t.clock.t += 1000;
      const r = await frame(m, seq, (from + k) * RATE, speech(1000));
      expect(r.statusCode, r.body).toBe(200);
    }
  };
  /** One provisional tick, and its step to its end. */
  const tick = async () => {
    svc.liveTick();
    await svc.idle();
  };
  return { ...t, svc, live, frame, speak, tick };
}

describe("the live route (P4, Q3)", () => {
  it("frames go into the provisional buffer only: no piece, no lastPieceAt, no confirmed limit touched", async () => {
    const t = await setup();
    const m = await t.create();
    const before = t.db.select().from(meetings).get()!;
    t.clock.t += 1000;
    const r = await t.frame(m, 1, 0, speech(1000));
    expect([r.statusCode, r.json()]).toEqual([200, { ok: true, kept: RATE, gap: false }]);
    const after = t.db.select().from(meetings).get()!;
    expect(after.lastPieceAt).toBe(before.lastPieceAt);
    expect(after.recordedMs).toBe(0);
    expect(after.transcriptVersion).toBe(before.transcriptVersion);
    expect(t.db.select().from(meetingPieces).all()).toEqual([]);
    expect((await t.view(m.conversation.id)).pieces.received).toBe(0);
  });

  it("the gates: session, owner, switch, recording only, the type, the place, the size (declared and as it comes)", async () => {
    const t = await setup();
    const m = await t.create();
    const tick = () => (t.clock.t += 1000);
    tick();
    const err = async (p: Promise<{ statusCode: number; json: () => { error: string } }>) => {
      const r = await p;
      tick();
      return [r.statusCode, r.json().error];
    };
    expect(await err(t.frame(m, 1, 0, speech(1000), { session: undefined }))).toEqual([
      403,
      "meeting_session_mismatch",
    ]);
    expect(await err(t.frame(m, 1, 0, speech(1000), { session: "x".repeat(32) }))).toEqual([
      403,
      "meeting_session_mismatch",
    ]);
    // Someone else's meeting: refused by its resource's owner check before anything is read.
    expect([403, 404]).toContain(
      (await t.frame(m, 1, 0, speech(1000), { cookie: t.f.cookies.stranger })).statusCode,
    );
    expect(await err(t.frame(m, 1, 0, speech(1000), { type: "audio/webm" }))).toEqual([
      415,
      "meeting_live_frame",
    ]);
    expect(await err(t.frame(m, 0, 0, speech(1000)))).toEqual([400, "meeting_live_frame"]);
    // The piece being recorded at most (a few more for uploads on their way).
    expect(await err(t.frame(m, 5, 0, speech(1000)))).toEqual([409, "meeting_live_ahead"]);
    expect(await err(t.frame(m, 1, 35 * RATE, speech(1000)))).toEqual([400, "meeting_live_frame"]);
    expect(await err(t.frame(m, 1, 0, Buffer.alloc(0)))).toEqual([400, "meeting_live_frame"]);
    expect(await err(t.frame(m, 1, 0, Buffer.alloc(33)))).toEqual([400, "meeting_live_frame"]);
    expect(await err(t.frame(m, 1, 0, Buffer.alloc(64_002)))).toEqual([413, "meeting_live_frame"]);
    // No declared length: cut off at 64,000 bytes as it comes.
    const s = new PassThrough();
    const pending = t.frame(m, 1, 0, s);
    s.write(Buffer.alloc(40_000));
    s.end(Buffer.alloc(40_000));
    const big = await pending;
    tick();
    expect([big.statusCode, big.json().error]).toEqual([413, "meeting_live_frame"]);
    // A stream of the right size is taken.
    const ok = new PassThrough();
    const p2 = t.frame(m, 1, 0, ok);
    ok.end(speech(1000));
    expect((await p2).statusCode).toBe(200);
    tick();
    // The switch off.
    t.svc.setEnabled(false);
    expect(await err(t.frame(m, 1, RATE, speech(1000)))).toEqual([403, "meeting_disabled"]);
  });

  it("not while finishing; a repeat is nothing, an overlap refused, a hole a gap; 4 a second", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    expect((await t.frame(m, 1, 0, speech(1000))).json()).toEqual({ ok: true, kept: RATE, gap: false });
    t.clock.t += 1000;
    expect((await t.frame(m, 1, 0, speech(1000))).json()).toEqual({ ok: true, kept: 0, gap: false });
    t.clock.t += 1000;
    const o = await t.frame(m, 1, RATE / 2, speech(1000));
    expect([o.statusCode, o.json().error]).toEqual([409, "meeting_live_order"]);
    t.clock.t += 1000;
    expect((await t.frame(m, 1, 3 * RATE, speech(1000))).json()).toEqual({ ok: true, kept: RATE, gap: true });
    // Rate: four a second.
    t.clock.t += 10_000;
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await t.frame(m, 1, (4 + i) * RATE, speech(100))).statusCode);
    expect(codes).toEqual([200, 200, 200, 200, 429]);
    // 회의 종료: refused from then on, and nothing provisional left.
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    t.clock.t += 1000;
    const f = await t.frame(m, 1, 20 * RATE, speech(1000));
    expect([f.statusCode, f.json().error]).toEqual([409, "meeting_not_recording"]);
    expect(t.svc.provisionalFor(m.conversation.id)).toBeUndefined();
  });

  it("PR #293 r1: signed out while its body came — refused right before it is buffered", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    const body = new PassThrough();
    const pending = t.frame(m, 1, 0, body);
    body.write(speech(500));
    await new Promise((r) => setTimeout(r, 20));
    const out = await t.api(t.f.cookies.owner, "POST", "/api/auth/logout", {});
    expect(out.statusCode).toBeLessThan(300);
    body.end(speech(500));
    const r = await pending;
    expect([r.statusCode, r.json().error]).toEqual([403, "forbidden"]);
    expect(t.svc.provisionalFor(m.conversation.id)).toBeUndefined();
  });

  it("PR #293 r1: a refused body's bytes stay counted against the byte rate", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    const big = async () => {
      const s = new PassThrough();
      const p = t.frame(m, 1, 0, s);
      s.write(Buffer.alloc(40_000));
      s.end(Buffer.alloc(40_000));
      return p;
    };
    expect((await big()).statusCode).toBe(413);
    // ~64,000 bytes consumed of the 128,000 burst: a second body that may be 64,000 does not fit any more.
    const r = await big();
    expect([r.statusCode, r.json().error]).toEqual([429, "meeting_live_rate"]);
  });

  it("PR #293 r1: the switch off (the close's same drop) cuts off a meeting's first frame being received", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    const s = new PassThrough();
    const pending = t.frame(m, 1, 0, s);
    s.write(Buffer.alloc(1000));
    await new Promise((r) => setTimeout(r, 20));
    t.svc.setEnabled(false);
    const r = await pending;
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_not_recording"]);
  });

  it("PR #293 r1: a commit before any live sound still holds — piece 1's late frames before its cut are not kept", async () => {
    const t = await setup();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    t.clock.t += 1000;
    const r = await t.frame(m, 1, 20 * RATE, speech(1000));
    expect(r.json()).toEqual({ ok: true, kept: 0, gap: false });
  });

  it("without a provisional worker (the default in tests): refused for good (`meeting_live_off`)", async () => {
    const t = await start();
    const m = await t.create();
    const r = await t.app.inject({
      method: "PUT",
      url: `/api/meetings/${m.conversation.id}/live`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        [MEETING_SESSION_HEADER]: m.recorderSession,
        [MEETING_LIVE_SEQ_HEADER]: "1",
        [MEETING_LIVE_SAMPLE_HEADER]: "0",
      },
      payload: speech(1000),
    });
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_live_off"]);
  });
});

describe("scheduling and the worker (P1, P2, Q2, Q5)", () => {
  it("a start (its warm-up) then calls; lines on the meeting's timeline; the generation folder kept by the sweep, removed after", async () => {
    const t = await setup();
    const m = await t.create();
    // The first frames start the worker (its warm-up); under two seconds of tail, no call.
    await t.speak(m, 1, 0, 1);
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(0);
    await t.speak(m, 1, 1, 3);
    const dir = t.live.st.workers[0]!.dir;
    expect(path.dirname(dir)).toBe(fs.realpathSync(storagePaths(t.dataDir).meetingScratch));
    expect(fs.existsSync(path.join(dir, "in", "warm.wav"))).toBe(true);
    // The passes (the sweep) leave the live generation's folder alone.
    await t.idle();
    expect(fs.existsSync(dir)).toBe(true);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    expect(t.live.st.calls[0]!.existed).toBe(true);
    expect(t.live.st.calls[0]!.seconds).toBeGreaterThan(3);
    // The tail's WAV is removed right after its answer.
    expect(fs.existsSync(t.live.st.calls[0]!.wav)).toBe(false);
    const p = t.svc.provisionalFor(m.conversation.id)!;
    expect(p.lines).toHaveLength(1);
    // RT3: text only, in order — no meeting time.
    expect(p.lines).toEqual(["잠정문장1"]);
    // No new sound: no other call.
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    // Logs: ids, codes, counts, times — never the words.
    const log = t.log.join("");
    expect(log).toContain("meeting.live_ready");
    expect(log).toContain("meeting.live_call");
    expect(log).not.toContain("잠정문장");
    // 회의 종료: the lines go, the worker stops, its folder with it.
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    await t.idle();
    expect(t.svc.provisionalFor(m.conversation.id)).toBeUndefined();
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    for (let i = 0; i < 50 && fs.existsSync(dir); i++) await new Promise((r) => setTimeout(r, 5));
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("confirmed first: a tick while a confirmed step holds the slot does nothing (dropped, never replayed)", async () => {
    let release!: () => void;
    const block = new Promise<void>((r) => (release = r));
    const t = await setup({ script: { block } });
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    // Piece 1 is uploaded: its words step takes the slot (and waits).
    await t.upload(m, 1, piece(SPEECH(5)));
    for (let i = 0; i < 200 && t.calls.transcribe.length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    t.svc.liveTick();
    t.svc.liveTick();
    expect(t.live.st.calls).toHaveLength(0);
    release();
    await t.idle();
    // The missed ticks are not replayed when the confirmed step ends.
    expect(t.live.st.calls).toHaveLength(0);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
  });

  it("the next piece due within 1.5 s: no call, no start", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 25, 4);
    // The newest frame ends at 29 s of a 30 s piece: due in 1 s.
    await t.tick();
    expect(t.live.st.workers).toHaveLength(0);
  });

  it("PR #293 r1: confirmed work during a call cancels it at once — no release by the test; the confirmed step starts, the wait logged", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    await t.tick();
    // The call never answers by itself.
    t.live.st.callGate = new Promise<void>(() => undefined);
    t.svc.liveTick();
    for (let i = 0; i < 200 && t.live.st.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect(t.live.st.calls).toHaveLength(1);
    // A piece arrives meanwhile: the call is cancelled (its worker killed) and the piece's step starts.
    const arrived = Date.now();
    await t.upload(m, 1, piece(SPEECH(5)));
    for (let i = 0; i < 500 && t.calls.transcribe.length === 0; i++)
      await new Promise((r) => setTimeout(r, 2));
    expect(t.calls.transcribe).toHaveLength(1);
    expect(Date.now() - arrived).toBeLessThan(1000);
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    await t.idle();
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual([]);
    // The wait from the confirmed arrival to its start is logged; giving way is no failure.
    const yields = t.log.filter((l) => l.includes('"meeting.live_yield"'));
    expect(yields, t.log.filter((l) => l.includes("live")).join("")).toHaveLength(1);
    expect((JSON.parse(yields[0]!) as { durationMs: number }).durationMs).toBeLessThan(1000);
    expect(t.log.join("")).not.toContain("meeting.live_failed");
    // The next tick starts a worker again at once (no backoff).
    t.live.st.callGate = undefined;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
  });

  it("past its budget: the worker stopped and started again after the backoff; five in a row: lines off, the recording goes on", async () => {
    const t = await setup({ limits: { pieceSeconds: 600 } });
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    t.live.st.answer = () => ({ ok: false, code: "timeout" });
    const fails = () => (t.log.join("").match(/meeting\.live_failed/g) ?? []).length;
    await t.tick(); // start
    await t.tick(); // call → timeout
    expect(fails()).toBe(1);
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    // Within the backoff (2 s): no new start.
    t.clock.t += 1000;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    const backoff = [2000, 4000, 8000, 16_000];
    for (const [i, wait] of backoff.entries()) {
      t.clock.t += wait + 1;
      await t.tick(); // start again
      expect(t.live.st.workers).toHaveLength(i + 2);
      await t.tick(); // call → timeout
      expect(fails()).toBe(i + 2);
    }
    expect(t.log.join("")).toContain("meeting.live_off");
    expect(t.svc.provisionalFor(m.conversation.id)).toEqual({ lines: [], gaps: 0, off: true });
    t.clock.t += 1000;
    const r = await t.frame(m, 1, 10 * RATE, speech(1000));
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_live_off"]);
    // The confirmed recording is untouched.
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    expect((await t.view(m.conversation.id)).pieces.done).toBe(1);
  });

  it("PR #293 r1: confirmed work during the worker's start (its warm-up) cancels it at once (no failure)", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    t.live.st.startGate = new Promise<void>(() => undefined);
    t.svc.liveTick();
    expect(t.live.st.workers).toHaveLength(1);
    const began = Date.now();
    await t.upload(m, 1, piece(SPEECH(5)));
    for (let i = 0; i < 500 && t.calls.transcribe.length === 0; i++)
      await new Promise((r) => setTimeout(r, 2));
    expect(t.calls.transcribe).toHaveLength(1);
    expect(Date.now() - began).toBeLessThan(1000);
    await t.idle();
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    expect(t.log.join("")).not.toContain("meeting.live_failed");
    // The next tick may start again at once (giving way is no failure: no backoff).
    t.live.st.startGate = undefined;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
    expect(t.live.st.workers[1]!.up).toBe(true);
  });

  it("PR #293 r1: a stop whose exit is not seen: the slot is freed, but no next worker and its folder kept until the exit", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    let exit!: () => void;
    t.live.st.exitGate = new Promise<void>((r) => (exit = r));
    await t.tick();
    const dir = t.live.st.workers[0]!.dir;
    t.live.st.exitGate = undefined;
    t.live.st.answer = () => ({ ok: false, code: "timeout" });
    await t.tick();
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    expect(t.log.join("")).toContain('"meetingCode":"live_stop_unconfirmed"');
    // Past the backoff: still no next generation, the folder still there (and kept by the sweep).
    t.clock.t += 10_000;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    expect(fs.existsSync(dir)).toBe(true);
    // Its exit is seen: the folder goes, the next generation may start.
    exit();
    for (let i = 0; i < 100 && fs.existsSync(dir); i++) await new Promise((r) => setTimeout(r, 2));
    expect(fs.existsSync(dir)).toBe(false);
    t.live.st.answer = undefined;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
  });

  it("PR #293 r1: an error answer keeps the worker but its next call waits the backoff too", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    await t.tick();
    t.live.st.answer = () => ({ ok: false, code: "error" });
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    expect(t.live.st.workers[0]!.up).toBe(true);
    // New sound, but within the backoff: no call to the worker still running.
    await t.speak(m, 2, 4, 1);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    t.clock.t += 2000;
    t.live.st.answer = undefined;
    await t.tick();
    expect(t.live.st.calls).toHaveLength(2);
  });

  it("PR #293 r1: failures belong to the meeting's lines — a next meeting starts with none", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    t.live.st.startOk = false;
    for (let i = 0; i < 3; i++) {
      await t.tick();
      t.clock.t += 60_000;
      await t.speak(m, 2, 4 + i, 1);
    }
    expect((t.log.join("").match(/live_start_failed/g) ?? []).length).toBe(3);
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    await t.settle(m.conversation.id);
    // Another meeting: its first try is at once (no backoff carried over) and the count starts again.
    const m2 = await t.create();
    t.live.st.startOk = true;
    await t.speak(m2, 1, 0, 3);
    const before = t.live.st.workers.length;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(before + 1);
    expect(t.live.st.workers.at(-1)!.up).toBe(true);
  });

  it("a live folder left by an earlier process is removed at start (the sweep)", async () => {
    const dataDir = path.join(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-live-"))),
      "data",
    );
    closers.push(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const left = path.join(storagePaths(dataDir).meetingScratch, "live-3-left");
    fs.mkdirSync(path.join(left, "in"), { recursive: true });
    fs.writeFileSync(path.join(left, "in", "tail-1.wav"), "x");
    await setup({ dataDir });
    expect(fs.existsSync(left)).toBe(false);
  });

  it("a worker gone between calls (a memory kill): a failure, stopped, started again after the backoff", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 3);
    await t.tick();
    t.live.st.workers[0]!.up = false;
    await t.tick();
    expect(t.log.join("")).toContain('"meetingCode":"live_exit"');
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    t.clock.t += 2001;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
  });

  it("a start that fails counts; a successful call resets the count", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    t.live.st.startOk = false;
    await t.tick();
    expect(t.log.join("")).toContain('"meetingCode":"live_start_failed"');
    t.live.st.startOk = true;
    t.clock.t += 2001;
    await t.speak(m, 1, 4, 1);
    await t.tick();
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toHaveLength(1);
  });
});

describe("replacement by piece number (RT1, RT3)", () => {
  it("a commit of piece 1 drops piece 1's PCM and lines (wherever its cut is); piece 2's stay — text only, in order", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 26, 4);
    await t.speak(m, 2, 0, 3);
    await t.tick();
    t.live.st.answer = (_n, seconds) => ({
      ok: true,
      secs: 0.5,
      segments: [
        { start: 0.2, end: 3.2, text: "조각1 끝" },
        { start: 4.1, end: Math.min(seconds - 0.4, 6), text: "조각2 처음" },
      ],
    });
    await t.tick();
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual(["조각1 끝", "조각2 처음"]);
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual(["조각2 처음"]);
  });
});

describe("discarding (Q8)", () => {
  const ready = async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    await t.tick();
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toHaveLength(1);
    return { t, m, id: m.conversation.id };
  };
  const gone = async (t: Awaited<ReturnType<typeof setup>>, id: string) => {
    await t.svc.idle();
    expect(t.svc.provisionalFor(id)).toBeUndefined();
    expect(t.live.st.workers.every((w) => w.stopped)).toBe(true);
  };

  it("녹음 중단 (an end intent), the switch off, a deletion, the permission taken back, the close", async () => {
    {
      const { t, id } = await ready();
      expect(
        (await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" })).statusCode,
      ).toBe(200);
      await gone(t, id);
    }
    {
      const { t, id } = await ready();
      t.svc.setEnabled(false);
      await gone(t, id);
    }
    {
      const { t, id } = await ready();
      expect((await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`)).statusCode).toBeLessThan(
        300,
      );
      await gone(t, id);
    }
    {
      const { t, m, id } = await ready();
      const set = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/skills`, {
        skills: ["python-scratchpad"],
      });
      expect(set.statusCode).toBe(200);
      t.clock.t += 1000;
      const r = await t.frame(m, 1, 4 * RATE, speech(1000));
      expect([r.statusCode, r.json().error]).toEqual([403, "meeting_not_allowed"]);
      await gone(t, id);
    }
    {
      const { t, id } = await ready();
      await t.app.close();
      expect(t.svc.provisionalFor(id)).toBeUndefined();
      expect(t.live.st.workers.every((w) => w.stopped)).toBe(true);
    }
  });

  it("the permission taken back is also seen by the tick (no frame needed)", async () => {
    const { t, id } = await ready();
    await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    t.svc.liveTick();
    await gone(t, id);
  });

  it("an answer that comes after a discard is never shown; 회의 종료 cancels a call at once (no failure)", async () => {
    const { t, m, id } = await ready();
    await t.speak(m, 1, 4, 2);
    t.live.st.callGate = new Promise<void>(() => undefined);
    t.svc.liveTick();
    for (let i = 0; i < 200 && t.live.st.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 2));
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    await t.svc.idle();
    expect(t.live.st.workers.every((w) => w.stopped)).toBe(true);
    expect(t.svc.provisionalFor(id)).toBeUndefined();
    // Dropped by a discard: not the worker's failure.
    expect(t.log.join("")).not.toContain("meeting.live_failed");
  });

  it("frames being received when the recording ends are cut off", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    const s = new PassThrough();
    const pending = t.frame(m, 1, 0, s);
    s.write(Buffer.alloc(1000));
    await new Promise((r) => setTimeout(r, 20));
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    s.end(Buffer.alloc(1000));
    const r = await pending;
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_not_recording"]);
    expect(t.svc.provisionalFor(m.conversation.id)).toBeUndefined();
  });
});
describe("PR #293 r2", () => {
  it("P3: a recording meeting is a warm-up candidate before its first frame (confirmed work still first)", async () => {
    let release!: () => void;
    const block = new Promise<void>((r) => (release = r));
    const t = await setup({ script: { block } });
    const m = await t.create();
    // A piece is being transcribed: the tick does nothing.
    await t.upload(m, 1, piece(SPEECH(5)));
    for (let i = 0; i < 200 && t.calls.transcribe.length === 0; i++)
      await new Promise((r) => setTimeout(r, 5));
    t.svc.liveTick();
    expect(t.live.st.workers).toHaveLength(0);
    release();
    await t.idle();
    // No frame yet: the worker warms up all the same.
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    expect(t.live.st.workers[0]!.up).toBe(true);
    expect(t.svc.provisionalFor(m.conversation.id)).toBeUndefined();
    // 회의 종료: no meeting needs it — stopped.
    expect((await t.finish(m, 1)).statusCode).toBe(200);
    await t.idle();
    expect(t.live.st.workers[0]!.stopped).toBe(true);
  });

  it("a tail's WAV that cannot be written: the meeting's failure (`live_wav`) with its backoff; its folder unusable — the worker and folder are taken back, the next generation works", async () => {
    const t = await setup({ limits: { pieceSeconds: 600 } });
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    // The worker's `in/` is gone and a file stands in its place.
    const inDir = path.join(t.live.st.workers[0]!.dir, "in");
    fs.rmSync(inDir, { recursive: true, force: true });
    fs.writeFileSync(inDir, "not a folder");
    await t.tick();
    expect(t.log.join("")).toContain('"meetingCode":"live_wav"');
    // Within the backoff: nothing.
    await t.tick();
    expect((t.log.join("").match(/"live_wav"/g) ?? []).length).toBe(1);
    // Past it: the WAV left behind still cannot go — the worker is stopped (its folder with it).
    t.clock.t += 2001;
    await t.tick();
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    // A next generation (after the backoff) works.
    t.clock.t += 4001;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toHaveLength(1);
  });

  it("RT1: once piece 1 is confirmed (before any sound came), its frames are not taken — piece 2's are", async () => {
    const t = await setup();
    const m = await t.create();
    await t.upload(m, 1, piece([[5, 3000]]));
    await t.idle();
    t.clock.t += 1000;
    expect((await t.frame(m, 1, 3 * RATE, speech(500))).json()).toEqual({ ok: true, kept: 0, gap: false });
    t.clock.t += 1000;
    expect((await t.frame(m, 2, 0, speech(1000))).json()).toMatchObject({ ok: true, kept: RATE });
  });

  it("RT2: frames lost at a piece's end — everything provisional starts over (lines too)", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    await t.tick();
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toHaveLength(1);
    // Piece 2 starts 30 s into the stream: piece 1's last 26 s never came.
    for (let k = 0; k < 4; k++) {
      t.clock.t += 1000;
      const r = await t.frame(m, 2, k * RATE, speech(1000));
      expect(r.json().gap).toBe(k === 0);
    }
    const p = t.svc.provisionalFor(m.conversation.id)!;
    expect(p.gaps).toBe(1);
    expect(p.lines).toEqual([]);
  });

  it("RT2: a late boundary whose `reset` was lost is seen by the server itself (the piece starts before the last one ended)", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 3);
    t.clock.t += 1000;
    const r = await t.frame(m, 2, 800, speech(1000), { headers: { "x-live-at": String(3 * RATE) } });
    expect(r.json()).toEqual({ ok: true, kept: RATE, gap: true });
  });

  it("a frame marked `x-live-reset`: a gap — the run starts again", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 3);
    t.clock.t += 1000;
    const r = await t.frame(m, 2, 800, speech(1000), {
      headers: { "x-live-at": String(3 * RATE), "x-live-reset": "1" },
    });
    expect(r.json()).toEqual({ ok: true, kept: RATE, gap: true });
  });
});

describe("PR #293 r3", () => {
  it("a tick whose confirmed-work reading fails takes no slot (not a free one); the next one that reads none does", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 3);
    const svc = t.svc as unknown as { nextJob: () => unknown };
    const read = vi.spyOn(svc, "nextJob").mockImplementation(() => {
      throw new Error("database busy");
    });
    t.svc.liveTick();
    expect(t.live.st.workers).toHaveLength(0);
    read.mockRestore();
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
  });

  it("P3: before the first frame, a warm-up is not begun when the next piece is due within 1.5 s (from the start, then the last piece)", async () => {
    const t = await setup();
    const began = t.clock.t;
    await t.create();
    t.clock.t = began + 29_000;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(0);
    t.clock.t = began + 31_000;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    // From the last piece received: due again 30 s after it.
    const t2 = await setup();
    const m2 = await t2.create();
    t2.clock.t += 40_000;
    await t2.upload(m2, 1, piece(SPEECH(5)));
    await t2.idle();
    const got = t2.clock.t;
    t2.clock.t = got + 29_200;
    await t2.tick();
    expect(t2.live.st.workers).toHaveLength(0);
    t2.clock.t = got + 31_000;
    await t2.tick();
    expect(t2.live.st.workers).toHaveLength(1);
  });

  it("RT5: an answer that is only a known hallucination is never shown (the lines stay as they were)", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    t.live.st.answer = () => ({
      ok: true,
      secs: 0.4,
      segments: [{ start: 0, end: 1, text: "시청해 주셔서 감사합니다." }],
    });
    await t.tick();
    expect(t.live.st.calls).toHaveLength(1);
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual([]);
    expect(t.log.join("")).not.toContain("감사합니다");
    // The same phrase with other words: shown.
    await t.speak(m, 1, 4, 2);
    t.live.st.answer = () => ({
      ok: true,
      secs: 0.4,
      segments: [{ start: 0, end: 2, text: "감사합니다. 회의를 시작하겠습니다." }],
    });
    await t.tick();
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual(["감사합니다. 회의를 시작하겠습니다."]);
  });
});

describe("PR #293 r4", () => {
  it("a piece further than the received pieces allow: `409 meeting_live_ahead` for that frame only — taken once piece 1 is in", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    const r = await t.frame(m, 4, 0, speech(1000));
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_live_ahead"]);
    await t.upload(m, 1, piece(SPEECH(5)));
    t.clock.t += 1000;
    expect((await t.frame(m, 4, RATE, speech(1000))).statusCode).toBe(200);
  });

  it("a reading of the meeting that fails once keeps its tail and the pieces it knows confirmed; a tail made again knows them from the database", async () => {
    const t = await setup();
    const m = await t.create();
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    await t.speak(m, 2, 0, 2);
    const svc = t.svc as unknown as { get: (id: string) => unknown; liveTails: Map<string, unknown> };
    const real = svc.get.bind(t.svc);
    let fail = 1;
    const read = vi.spyOn(svc, "get").mockImplementation((id: string) => {
      if (fail-- > 0) throw new Error("database busy");
      return real(id);
    });
    t.svc.liveTick();
    read.mockRestore();
    expect(svc.liveTails.has(m.conversation.id)).toBe(true);
    t.clock.t += 1000;
    expect((await t.frame(m, 1, 29 * RATE, speech(500))).json()).toMatchObject({ kept: 0 });
    // Dropped and made again (another tab's frames after a discard): still knows piece 1 is confirmed.
    svc.liveTails.delete(m.conversation.id);
    t.clock.t += 1000;
    expect((await t.frame(m, 1, 29 * RATE, speech(500))).json()).toMatchObject({ kept: 0 });
  });

  it("the next piece due in exactly 1.5 s: no start (within the protection, its edge too)", async () => {
    const t = await setup();
    const m = await t.create();
    t.clock.t += 1000;
    expect((await t.frame(m, 1, Math.round(27.5 * RATE), speech(1000))).statusCode).toBe(200);
    // The newest frame ends at 28.5 s of a 30 s piece, just now: due in exactly 1500 ms.
    await t.tick();
    expect(t.live.st.workers).toHaveLength(0);
    // Its next piece's first frame: due in 29 s — started.
    t.clock.t += 1000;
    await t.frame(m, 2, 0, speech(1000), { headers: { "x-live-at": String(Math.round(28.5 * RATE)) } });
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
  });

  it("a tail's WAV whose removal failed is removed before the next call; one that still will not: the worker and its folder go", async () => {
    const t = await setup({ limits: { pieceSeconds: 600 } });
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    const inDir = path.join(t.live.st.workers[0]!.dir, "in");
    // During the first call its folder is made read-only: the WAV cannot be removed after it.
    t.live.st.answer = (n) => {
      if (n === 1) fs.chmodSync(inDir, 0o500);
      return { ok: true, secs: 0.4, segments: [{ start: 0, end: 1, text: `잠정${n}` }] };
    };
    await t.tick();
    const first = t.live.st.calls[0]!.wav;
    expect(fs.existsSync(first)).toBe(true);
    // Writable again: the next call removes it first.
    fs.chmodSync(inDir, 0o700);
    t.clock.t += 2001;
    await t.speak(m, 1, 4, 2);
    await t.tick();
    expect(fs.existsSync(first)).toBe(false);
    expect(t.live.st.calls).toHaveLength(2);
    expect(t.live.st.workers[0]!.stopped).toBe(false);
    // A removal that keeps failing: the worker is stopped and its folder taken back.
    t.live.st.answer = (n) => {
      if (n === 3) fs.chmodSync(inDir, 0o500);
      return { ok: true, secs: 0.4, segments: [{ start: 0, end: 1, text: `잠정${n}` }] };
    };
    await t.speak(m, 1, 6, 2);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(3);
    t.clock.t += 2001;
    await t.speak(m, 1, 8, 2);
    await t.tick();
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    expect(t.log.join("")).toContain('"meetingCode":"live_wav"');
    // Its folder goes once its exit is seen (the removal makes a read-only folder writable itself) — or the next sweep.
    if (fs.existsSync(inDir)) fs.chmodSync(inDir, 0o700);
    const dir = t.live.st.workers[0]!.dir;
    await t.idle();
    for (let i = 0; i < 100 && fs.existsSync(dir); i++) await new Promise((r) => setTimeout(r, 5));
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("the window a call holds counts against the live memory while it runs", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    t.live.st.callGate = new Promise<void>(() => undefined);
    t.svc.liveTick();
    for (let i = 0; i < 200 && t.live.st.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    const svc = t.svc as unknown as { liveCallBytes: number };
    expect(svc.liveCallBytes).toBeGreaterThan(3 * RATE * 2);
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    await t.svc.idle();
    expect(svc.liveCallBytes).toBe(0);
  });
});

describe("PR #293 r5", () => {
  it("P1: a provisional hook that fails on the confirmed path changes nothing confirmed (and reads nothing there)", async () => {
    const t = await setup();
    const m = await t.create();
    const svc = t.svc as unknown as {
      liveCommitted: (id: string, seq: number) => void;
      liveTails: Map<string, unknown>;
    };
    const hook = vi.spyOn(svc, "liveCommitted").mockImplementation(() => {
      throw new Error("provisional state broken");
    });
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    hook.mockRestore();
    const v = await t.view(m.conversation.id);
    expect([v.status, v.errorCode, v.pieces.done]).toEqual(["recording", null, 1]);
    expect(t.log.join("")).toContain("meeting.live_failed");
    // A commit with no tail reads nothing and makes no tail (the next frame or tick makes it from the database).
    await t.upload(m, 2, piece(SPEECH(6)));
    await t.idle();
    expect(svc.liveTails.has(m.conversation.id)).toBe(false);
    t.clock.t += 1000;
    // Its tail made now knows pieces 1 and 2 are confirmed.
    expect((await t.frame(m, 2, 29 * RATE, speech(500))).json()).toMatchObject({ kept: 0 });
    // A discard hook on 회의 종료 that fails: the finish still goes through.
    const discard = vi
      .spyOn(t.svc as unknown as { liveDiscard: () => void }, "liveDiscard")
      .mockImplementation(() => {
        throw new Error("provisional state broken");
      });
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    discard.mockRestore();
    await t.idle();
    expect(t.app.meetings!.get(m.conversation.id)!.status).not.toBe("stopped");
  });

  it("`meeting.live_call` counts the lines really added", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    await t.tick();
    t.live.st.answer = () => ({
      ok: true,
      secs: 0.4,
      segments: [
        { start: 0, end: 1, text: "회의를 시작합니다" },
        { start: 1, end: 2, text: "ありがとう" },
      ],
    });
    await t.tick();
    const call = t.log
      .filter((l) => l.includes('"meeting.live_call"'))
      .map((l) => JSON.parse(l) as { count: number });
    expect(call.at(-1)!.count).toBe(1);
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual(["회의를 시작합니다"]);
  });

  it("a tail's WAV is written whole — a short write goes on where it stopped", () => {
    const writes: [number, number][] = [];
    const out: Buffer[] = [];
    const half = (_fd: number, b: Buffer, offset: number, length: number) => {
      const n = Math.max(1, Math.floor(length / 2));
      writes.push([offset, n]);
      out.push(Buffer.from(b.subarray(offset, offset + n)));
      return n;
    };
    const buf = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));
    writeAll(3, buf, half);
    expect(Buffer.concat(out).equals(buf)).toBe(true);
    expect(writes[0]).toEqual([0, 500]);
    expect(() => writeAll(3, buf, () => 0)).toThrow();
  });
});

describe("PR #293 r6", () => {
  it("replan 2 (RT6): an earlier server's live folder (and its owner file, if an old build wrote one) goes with the start's sweep", async () => {
    const dataDir = path.join(
      fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-live-"))),
      "data",
    );
    closers.push(() => fs.rmSync(path.dirname(dataDir), { recursive: true, force: true }));
    const left = path.join(storagePaths(dataDir).meetingScratch, "live-9-left");
    fs.mkdirSync(path.join(left, "in"), { recursive: true });
    fs.writeFileSync(path.join(left, "owner.json"), JSON.stringify({ pid: 1, started: "x", token: "y" }));
    const t = await setup({ dataDir });
    expect(fs.existsSync(left)).toBe(false);
    // And a worker starts as soon as it is needed (nothing held back by an earlier server).
    const m = await t.create();
    await t.speak(m, 1, 0, 2);
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
  });

  it("a log of the provisional wait that fails never keeps the confirmed step from starting", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    t.live.st.startGate = new Promise<void>(() => undefined);
    t.svc.liveTick();
    expect(t.live.st.workers).toHaveLength(1);
    const log = (t.svc as unknown as { o: { log: { info: (...a: unknown[]) => unknown } } }).o.log;
    const info = log.info.bind(log);
    let threw = 0;
    const spy = vi.spyOn(log, "info").mockImplementation((...a: unknown[]) => {
      if (a[1] === "meeting.live_yield") {
        threw++;
        throw new Error("logger broken");
      }
      return info(...a);
    });
    try {
      await t.upload(m, 1, piece(SPEECH(5)));
      for (let i = 0; i < 500 && t.calls.transcribe.length === 0; i++)
        await new Promise((r) => setTimeout(r, 2));
      expect(t.calls.transcribe).toHaveLength(1);
      await t.idle();
      expect((await t.view(m.conversation.id)).pieces.done).toBe(1);
      expect(threw).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("PR #293 r7", () => {
  it("before the first frame, a piece's very due time (a whole period after the start) is due now — protected; a moment after, not", async () => {
    const t = await setup();
    const began = t.clock.t;
    await t.create();
    for (const [at, starts] of [
      [29_999, 0],
      [30_000, 0],
      [60_000, 0],
      [30_001, 1],
    ] as const) {
      t.clock.t = began + at;
      await t.tick();
      expect(t.live.st.workers, String(at)).toHaveLength(starts);
    }
  });
});

describe("PR #293 r8", () => {
  it("a request that throws: its WAV removed all the same, the worker's failure (`live_protocol`) — stopped, the backoff counted", async () => {
    const t = await setup({ limits: { pieceSeconds: 600 } });
    const m = await t.create();
    await t.speak(m, 1, 0, 4);
    t.live.st.rejects = true;
    const fails = () =>
      t.log.join("").match(/"meetingCode":"live_protocol"[^\n]*"msg":"meeting\.live_failed"/g) ?? [];
    await t.tick(); // start
    await t.tick(); // call → throws
    expect(t.live.st.calls).toHaveLength(1);
    expect(t.live.st.calls[0]!.existed).toBe(true);
    expect(fs.existsSync(t.live.st.calls[0]!.wav)).toBe(false);
    expect(fails()).toHaveLength(1);
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    const svc = t.svc as unknown as { liveLeftWavs: Set<string> };
    expect(svc.liveLeftWavs.size).toBe(0);
    // Within the backoff (2 s): no new start.
    t.clock.t += 1000;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    // After it: started again; a second throw — that WAV removed too, the count goes on.
    t.clock.t += 1001;
    await t.speak(m, 1, 4, 1);
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
    await t.tick();
    expect(t.live.st.calls).toHaveLength(2);
    expect(t.live.st.calls.map((c) => fs.existsSync(c.wav))).toEqual([false, false]);
    expect(fails()).toHaveLength(2);
    expect(t.log.join("")).toMatch(/"meetingCode":"live_protocol","count":2,"msg":"meeting\.live_failed"/);
    expect(svc.liveLeftWavs.size).toBe(0);
    // A call that answers again: lines shown, the count back to none.
    t.live.st.rejects = false;
    t.clock.t += 4001;
    await t.speak(m, 1, 5, 1);
    await t.tick();
    await t.tick();
    expect(t.svc.provisionalFor(m.conversation.id)?.lines.length).toBeGreaterThan(0);
  });

  it('the due time before the first frame unreadable: that tick starts nothing (not "not protected"); the next reads it again', async () => {
    const t = await setup();
    const began = t.clock.t;
    await t.create();
    const svc = t.svc as unknown as { get: (id: string) => unknown };
    const real = svc.get.bind(t.svc);
    let fail = 0;
    // Only the due time's reading fails (the meeting read from `liveDueBeforeSound`); every other reading works.
    const read = vi.spyOn(svc, "get").mockImplementation((id: string) => {
      if (fail > 0 && (new Error().stack ?? "").includes("liveDueBeforeSound")) {
        fail--;
        throw new Error("database busy");
      }
      return real(id);
    });
    // At a piece's very due time (protected): unreadable once — still nothing (it used to start the warm-up here).
    t.clock.t = began + 30_000;
    fail = 1;
    await t.tick();
    expect(fail).toBe(0);
    expect(t.live.st.workers).toHaveLength(0);
    // A moment after (not protected), unreadable once: this tick is left; the next one reads it and starts.
    t.clock.t = began + 30_001;
    fail = 1;
    await t.tick();
    expect(fail).toBe(0);
    expect(t.live.st.workers).toHaveLength(0);
    await t.tick();
    expect(t.live.st.workers).toHaveLength(1);
    read.mockRestore();
  });
});
