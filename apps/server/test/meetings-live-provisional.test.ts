import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  MEETING_SESSION_HEADER,
  type CreateMeetingResponse,
} from "@agentlee/shared";
import { meetingPieces, meetings } from "../src/db/schema.js";
import type { LiveAnswer, LiveWorkerFactory } from "../src/meetings/live-worker.js";
import { readWavPcm } from "../src/meetings/pcm.js";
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

/** The provisional worker, scripted: each worker's start, each call's answer, and waits the test opens. */
function fakeLive() {
  const st = {
    workers: [] as { gen: number; dir: string; up: boolean; stopped: boolean }[],
    calls: [] as Call[],
    startOk: true,
    startGate: undefined as Promise<void> | undefined,
    callGate: undefined as Promise<void> | undefined,
    answer: undefined as ((n: number, seconds: number) => LiveAnswer) | undefined,
  };
  const factory: LiveWorkerFactory = ({ gen, dir }) => {
    const w = { gen, dir, up: false, stopped: false };
    st.workers.push(w);
    return {
      gen,
      async start() {
        if (st.startGate) await st.startGate;
        if (w.stopped) return false;
        w.up = st.startOk;
        return w.up;
      },
      async request(wav) {
        const pcm = readWavPcm(wav);
        const seconds = (pcm?.length ?? 0) / (RATE * 2);
        st.calls.push({ gen, seconds, wav, existed: !!pcm });
        if (st.callGate) await st.callGate;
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
    expect(await err(t.frame(m, 5, 0, speech(1000)))).toEqual([400, "meeting_live_frame"]);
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
    expect(p.lines[0]!.text).toBe("잠정문장1");
    expect(p.lines[0]!.startMs).toBe(0);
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

  it("confirmed work during a call: its answer is dropped, the slot freed right after, the wait logged (Q2)", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    await t.tick();
    let release!: () => void;
    t.live.st.callGate = new Promise<void>((r) => (release = r));
    t.svc.liveTick();
    for (let i = 0; i < 200 && t.live.st.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect(t.live.st.calls).toHaveLength(1);
    // A piece arrives meanwhile: the call gives way.
    await t.upload(m, 1, piece(SPEECH(5)));
    expect(t.calls.transcribe).toHaveLength(0);
    release();
    await t.idle();
    expect(t.calls.transcribe).toHaveLength(1);
    expect(t.svc.provisionalFor(m.conversation.id)!.lines).toEqual([]);
    expect(t.log.join("")).toContain("meeting.live_yield");
    // Giving way is no failure: the worker is still the same one.
    expect(t.live.st.workers).toHaveLength(1);
    expect(t.live.st.workers[0]!.up).toBe(true);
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

  it("confirmed work during the worker's start: it waits the budget at most, then the start is given up (no failure)", async () => {
    const t = await setup();
    const m = await t.create();
    await t.speak(m, 2, 0, 4);
    t.live.st.startGate = new Promise<void>(() => undefined);
    t.svc.liveTick();
    expect(t.live.st.workers).toHaveLength(1);
    const began = Date.now();
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    expect(Date.now() - began).toBeGreaterThanOrEqual(1400);
    expect(t.calls.transcribe).toHaveLength(1);
    expect(t.live.st.workers[0]!.stopped).toBe(true);
    expect(t.log.join("")).not.toContain("meeting.live_failed");
    // The next tick may start again at once (giving way is no failure: no backoff).
    t.live.st.startGate = undefined;
    await t.tick();
    expect(t.live.st.workers).toHaveLength(2);
    expect(t.live.st.workers[1]!.up).toBe(true);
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

describe("timeline and replacement (Q1, Q4)", () => {
  it("piece 2's lines are placed after piece 1 (its live length until decoded, then its decoded start); a commit replaces only what it covered", async () => {
    const t = await setup();
    const m = await t.create();
    // Piece 1 live: 29.5 s… only its last 4 s here (a gap at the start is the first frame: no hole).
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
    const p = t.svc.provisionalFor(m.conversation.id)!;
    expect(p.lines.map((l) => l.text)).toEqual(["조각1 끝", "조각2 처음"]);
    // Piece 1 not uploaded yet: its live length (30 s) places piece 2.
    expect(p.lines[0]!.startMs).toBe(26_200);
    expect(p.lines[1]!.startMs).toBe(30_100);
    // Piece 1 is stored (cut at its quiet point near 28.8 s): its line before the cut goes, piece 2's stays.
    await t.upload(m, 1, piece(SPEECH(5)));
    await t.idle();
    const after = t.svc.provisionalFor(m.conversation.id)!;
    expect(after.lines.map((l) => l.text)).toEqual(["조각2 처음"]);
    // Placed from piece 1's decoded length now (the scripted decoder: exactly 30 s).
    expect(after.lines[0]!.startMs).toBe(30_100);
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

  it("an answer that comes after a discard is never shown (the generation and the meeting checked first)", async () => {
    const { t, m, id } = await ready();
    await t.speak(m, 1, 4, 2);
    let release!: () => void;
    t.live.st.callGate = new Promise<void>((r) => (release = r));
    t.svc.liveTick();
    for (let i = 0; i < 200 && t.live.st.calls.length < 2; i++) await new Promise((r) => setTimeout(r, 2));
    expect((await t.finish(m, 0)).statusCode).toBe(200);
    release();
    await t.svc.idle();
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
