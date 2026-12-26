import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Capture } from "../src/meeting/capture.js";

/**
 * #286 the recording tab's live tap: the conversion to 16 kHz s16 and its placement on the recorder's pieces (Q1), the
 * worklet processor itself, the sender's failures (transient: pause; permanent: off; the order refusal: one frame),
 * and its place in the recorder — opened after `rec.start()`, every piece's start noted, stopped the moment the
 * recording is being finished or dropped, never the recording's failure, kept when only the tab of tab + microphone
 * ends. AudioContext, the worklet, MediaRecorder and the API are fakes; nothing is played.
 */

type Answer = (...args: unknown[]) => Promise<unknown>;
const calls = vi.hoisted(() => ({
  upload: vi.fn<Answer>(async () => ({})),
  finish: vi.fn<Answer>(async () => ({})),
  stop: vi.fn<Answer>(async () => ({})),
  live: vi.fn<Answer>(async () => ({ ok: true, kept: 1, gap: false })),
}));
vi.mock("../src/api.js", () => ({ meetingsApi: calls, ApiError: class extends Error {} }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
});

async function waitFor(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 20_000 && !cond(); i++) await new Promise<void>((r) => setImmediate(r));
  if (!cond()) throw new Error(`never happened: ${what}`);
}

const ramp = (n: number, v: number | ((i: number) => number)) =>
  Float32Array.from({ length: n }, (_, i) => (typeof v === "number" ? v : v(i)));

describe("the framer: 16 kHz s16 on the recorder's pieces", () => {
  it("48 kHz: three context frames to one sample, exact places; 1-second frames; split at a piece boundary", async () => {
    const { LiveFramer } = await import("../src/meeting/live.js");
    const f = new LiveFramer(48_000);
    f.boundary(1, 0);
    const out = [];
    // 2.5 s of a constant level, in worklet-sized blocks.
    for (let at = 0; at < 120_000; at += 4096)
      out.push(...f.push(at, ramp(Math.min(4096, 120_000 - at), 0.25)));
    expect(out.map((x) => [x.seq, x.sample, x.pcm.length])).toEqual([
      [1, 0, 16_000],
      [1, 16_000, 16_000],
    ]);
    // The low-pass settles: a constant 0.25 is 0.25 · 32767.
    expect(Math.abs(out[1]!.pcm[100]! - Math.round(0.25 * 32767))).toBeLessThanOrEqual(2);
    // Piece 2 begins at context frame 129,000 (2.6875 s): the frame being built is split there.
    f.boundary(2, 129_000);
    const more = [...f.push(120_000, ramp(48_000, 0.25))];
    expect(more.map((x) => [x.seq, x.sample, x.pcm.length])).toEqual([
      [1, 32_000, 43_000 - 32_000],
      [2, 0, 48_000 - 43_000],
    ]);
    expect(f.sent).toBe(48_000);
  });

  it("44.1 kHz: the right number of samples; nothing before the first piece; a hole in the input starts a new frame", async () => {
    const { LiveFramer } = await import("../src/meeting/live.js");
    const f = new LiveFramer(44_100, 8000);
    f.boundary(1, 44_100); // the recorder started one second in
    const out = [...f.push(0, ramp(44_100 * 2, 0.1))];
    // Samples before 1 s are no piece's; the second 1 s is 16,000 samples (one frame of 8000 out, the rest building).
    expect(out.map((x) => [x.seq, x.sample])).toEqual([[1, 0]]);
    expect(out[0]!.pcm.length).toBe(8000);
    // The input stops for a while (no channel): the next block starts later — what was built goes out first.
    const after = f.push(44_100 * 3, ramp(4410, 0.1));
    expect(after.map((x) => [x.seq, x.sample])).toEqual([[1, 8000]]);
    expect(after[0]!.pcm.length).toBe(8000);
    const tail = f.flush();
    // The next one starts at 2 s of the piece: the server sees the hole.
    expect(tail[0]!.sample).toBe(32_000);
  });

  it("s16: clipped at full scale; a boundary noted after its samples were sent leaves a hole the server sees", async () => {
    const { LiveFramer } = await import("../src/meeting/live.js");
    const f = new LiveFramer(16_000, 500);
    f.boundary(1, 0);
    // A sample is given out once the next one comes: 2001 in, 2000 out — four frames sent under piece 1.
    const out = f.push(
      0,
      ramp(2001, (i) => (i % 2 ? 2 : -2)),
    );
    expect(out.map((x) => [x.seq, x.sample])).toEqual([
      [1, 0],
      [1, 500],
      [1, 1000],
      [1, 1500],
    ]);
    expect(out[0]!.pcm.every((v) => v === 32767 || v === -32768)).toBe(true);
    // Then the recorder says piece 2 began at 1200: what follows is piece 2's from 800 on — not from 0.
    f.boundary(2, 1200);
    const late = [...f.push(2001, ramp(999, 0)), ...f.flush()];
    expect(late.map((x) => [x.seq, x.sample])).toEqual([
      [2, 800],
      [2, 1300],
    ]);
    // PR #293 r2: the first frame after it says what was sent since 1200 is uncertain (`reset`), once.
    expect(late.map((x) => x.reset === true)).toEqual([true, false]);
    // A boundary noted in time (nothing sent past it yet): no mark.
    const g = new LiveFramer(16_000, 500);
    g.boundary(1, 0);
    g.push(0, ramp(1001, 0));
    g.boundary(2, 1600);
    const ok = [...g.push(1001, ramp(1000, 0)), ...g.flush()];
    expect(ok.some((x) => x.reset)).toBe(false);
  });
});

/**
 * The real processor (public/meeting-live-tap.js) on a fake worklet scope: `scope.currentFrame` is the context's frame,
 * and what it posts goes to `posted` and to `onPost` (a sender's node, PR #293 r8).
 */
function loadTap(onPost?: (m: { frame: number; data: Float32Array }) => void) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const src = fs.readFileSync(path.join(here, "../public/meeting-live-tap.js"), "utf8");
  const scope = { currentFrame: 0 };
  let Proc:
    | (new () => {
        process(i: Float32Array[][]): boolean;
        port: { onmessage?: (e: { data: unknown }) => void };
      })
    | undefined;
  const posted: { frame: number; data: Float32Array }[] = [];
  class AudioWorkletProcessor {
    port = {
      onmessage: undefined as undefined | ((e: { data: unknown }) => void),
      postMessage: (m: { frame: number; data: Float32Array }) => {
        posted.push(m);
        onPost?.(m);
      },
    };
  }
  new Function("AudioWorkletProcessor", "registerProcessor", "scope", `with (scope) { ${src} }`)(
    AudioWorkletProcessor,
    (name: string, c: typeof Proc) => {
      expect(name).toBe("meeting-live-tap");
      Proc = c;
    },
    scope,
  );
  return { p: new Proc!(), scope, posted };
}

describe("the worklet processor (public/meeting-live-tap.js)", () => {
  it("copies its one channel into blocks stamped with their first frame; a jump ends a block; stop ends it", () => {
    const { p, scope, posted } = loadTap();
    const q = (v: number) => [[Float32Array.from({ length: 128 }, () => v)]];
    for (let k = 0; k < 40; k++) {
      scope.currentFrame = k * 128;
      expect(p.process(q(k))).toBe(true);
    }
    // 40 × 128 = 5120: one block of 4096 from frame 0, 1024 still building.
    expect(posted.map((b) => [b.frame, b.data.length])).toEqual([[0, 4096]]);
    // A jump (the context skipped): the building block goes, the next starts at the new frame.
    scope.currentFrame = 100_000;
    p.process(q(1));
    expect(posted.map((b) => [b.frame, b.data.length])).toEqual([
      [0, 4096],
      [4096, 1024],
    ]);
    // No input: the building block goes too.
    p.process([[]]);
    expect(posted.at(-1)!.frame).toBe(100_000);
    p.port.onmessage!({ data: "stop" });
    expect(p.process(q(1))).toBe(false);
  });
});

/** An AudioContext with a worklet: blocks from the "processor" are pushed by the test through the node's port. */
function fakeAudio(o: { addModuleFails?: boolean } = {}) {
  type Node = {
    port: { onmessage: undefined | ((e: { data: unknown }) => void); postMessage: ReturnType<typeof vi.fn> };
    disconnect: ReturnType<typeof vi.fn>;
  };
  const nodes: Node[] = [];
  const ctxs: FakeCtx[] = [];
  class FakeCtx {
    state = "running";
    sampleRate = 48_000;
    currentTime = 0;
    audioWorklet = {
      addModule: vi.fn(async () => {
        if (o.addModuleFails) throw new Error("blocked");
      }),
    };
    constructor() {
      ctxs.push(this);
    }
    resume = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
    listeners = new Set<() => void>();
    addEventListener(ev: string, fn: () => void) {
      if (ev === "statechange") this.listeners.add(fn);
    }
    removeEventListener(ev: string, fn: () => void) {
      if (ev === "statechange") this.listeners.delete(fn);
    }
    /** The browser changes its state (`suspended`, `interrupted`, `running`): `statechange` to every listener. */
    become(state: string) {
      this.state = state;
      for (const fn of [...this.listeners]) fn();
    }
    createAnalyser() {
      return { fftSize: 0, getFloatTimeDomainData() {} };
    }
    /** The streams tapped. */
    sources: unknown[] = [];
    createMediaStreamSource(stream: unknown) {
      this.sources.push(stream);
      return { connect() {}, disconnect: vi.fn() };
    }
  }
  class FakeNode {
    port = { onmessage: undefined as undefined | ((e: { data: unknown }) => void), postMessage: vi.fn() };
    disconnect = vi.fn();
    constructor() {
      nodes.push(this);
    }
  }
  vi.stubGlobal("AudioContext", FakeCtx);
  vi.stubGlobal("AudioWorkletNode", FakeNode);
  /** One second of sound from context frame `frame` (48 kHz), in the worklet's blocks. */
  const second = (frame: number) => {
    for (let at = 0; at < 48_000; at += 4096)
      nodes.at(-1)!.port.onmessage!({
        data: { frame: frame + at, data: ramp(Math.min(4096, 48_000 - at), 0.2) },
      });
  };
  return { nodes, ctxs, second, FakeCtx };
}

describe("the sender", () => {
  const make = async (send: (f: unknown, s: AbortSignal) => Promise<unknown>, now = () => 0) => {
    const a = fakeAudio();
    const { LiveSender } = await import("../src/meeting/live.js");
    const ctx = new a.FakeCtx() as unknown as AudioContext;
    const s = new LiveSender({ ctx, stream: {} as MediaStream, send, now });
    s.boundary(1);
    s.start();
    await waitFor(() => a.nodes.length === 1, "the node");
    return { s, a };
  };

  it("frames go one at a time with their piece and place; a transient refusal pauses (dropping), a permanent one ends it", async () => {
    let t = 0;
    const sent: { seq: number; sample: number; n: number; at: number }[] = [];
    let fail: unknown;
    const { s, a } = await make(
      async (f) => {
        const x = f as { seq: number; sample: number; at: number; pcm: Int16Array };
        if (fail) throw fail;
        sent.push({ seq: x.seq, sample: x.sample, n: x.pcm.length, at: x.at });
      },
      () => t,
    );
    expect(a.ctxs[0]!.audioWorklet.addModule).toHaveBeenCalledWith("/meeting-live-tap.js");
    a.second(0);
    a.second(48_000);
    await waitFor(() => sent.length === 1, "one frame");
    expect(sent[0]).toEqual({ seq: 1, sample: 0, n: 16_000, at: 0 });
    // A busy server: paused; what comes within the backoff is dropped (the server sees a hole).
    fail = Object.assign(new Error("busy"), { status: 503, code: "meeting_live_busy" });
    a.second(96_000);
    await waitFor(() => s.state === "paused", "paused");
    fail = undefined;
    t += 500;
    a.second(144_000);
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(1);
    t += 1000;
    a.second(192_000);
    await waitFor(() => sent.length === 2, "sending again");
    // The frame of 3–4 s (the one of 2–3 s was refused, 2–3 s dropped while paused): its place in the stream jumps
    // past what was lost — the server sees the hole (PR #293 r1), whatever the pieces.
    expect(sent[1]!.sample).toBe(3 * 16_000);
    expect(sent[1]!.at).toBe(3 * 16_000);
    expect(sent[1]!.at).toBeGreaterThan(sent[0]!.at + sent[0]!.n);
    // One frame refused for its order, then one ahead of the pieces the server has (PR #293 r4): each dropped, the
    // next goes — the sending never ends for it.
    fail = Object.assign(new Error("order"), { status: 409, code: "meeting_live_order" });
    a.second(240_000);
    await new Promise((r) => setTimeout(r, 10));
    fail = Object.assign(new Error("ahead"), { status: 409, code: "meeting_live_ahead" });
    a.second(288_000);
    await new Promise((r) => setTimeout(r, 10));
    expect(s.state).toBe("on");
    fail = undefined;
    a.second(336_000);
    await waitFor(() => sent.length === 3, "after the order and ahead refusals");
    // A permanent refusal: off, nothing more.
    fail = Object.assign(new Error("off"), { status: 409, code: "meeting_live_off" });
    a.second(384_000);
    await waitFor(() => s.state === "off", "off");
    fail = undefined;
    a.second(432_000);
    await new Promise((r) => setTimeout(r, 10));
    expect(sent).toHaveLength(3);
    expect(a.nodes[0]!.disconnect).toHaveBeenCalled();
    expect(a.nodes[0]!.port.postMessage).toHaveBeenCalledWith("stop");
    // PR #293 r1 P3: nothing of it kept — the framer and its samples being built let go.
    expect(s.framer).toBeUndefined();
  });

  it("PR #293 r1 P3: stopped while a frame is being built: the framer (and its samples) let go", async () => {
    const send = vi.fn(async () => ({}));
    const { s, a } = await make(send);
    a.nodes[0]!.port.onmessage!({ data: { frame: 0, data: ramp(4096, 0.2) } });
    expect(s.framer).toBeDefined();
    s.stop();
    expect(s.framer).toBeUndefined();
    a.nodes[0]!.port.onmessage!({ data: { frame: 4096, data: ramp(48_000, 0.2) } });
    expect(send).not.toHaveBeenCalled();
  });

  it("RT7: the context suspended (or interrupted) and resumed — what was being built goes, the first frame after carries `reset`", async () => {
    for (const state of ["suspended", "interrupted"]) {
      const sent: { at: number; n: number; reset?: boolean }[] = [];
      const { s, a } = await make(async (f) => {
        const x = f as { at: number; pcm: Int16Array; reset?: boolean };
        sent.push({ at: x.at, n: x.pcm.length, ...(x.reset ? { reset: true } : {}) });
      });
      const ctx = a.ctxs[0]! as unknown as { become: (s: string) => void; listeners: Set<() => void> };
      a.second(0);
      a.second(48_000);
      // Half a second more (output samples 32,000–40,000 being built), then the context stops; its clock stands still,
      // so the next block continues the frames.
      a.nodes[0]!.port.onmessage!({ data: { frame: 96_000, data: ramp(24_000, 0.2) } });
      a.ctxs[0]!.currentTime = 120_000 / 48_000;
      ctx.become(state);
      ctx.become("running");
      a.second(120_000);
      a.second(168_000);
      await waitFor(() => sent.some((x) => x.reset), `a frame after ${state}`);
      await new Promise((r) => setTimeout(r, 10));
      // Before it: the frames already built (to 32,000). The half second being built is gone; the first frame after it
      // starts where the sound came back and says `reset` — once.
      expect(sent.filter((x) => x.reset).map((x) => x.at)).toEqual([40_000]);
      const first = sent.findIndex((x) => x.reset);
      expect(sent.slice(0, first).every((x) => x.at + x.n <= 32_000)).toBe(true);
      s.stop();
      expect(ctx.listeners.size).toBe(0);
    }
  });

  it("PR #293 r8: the real worklet holds sound from before the context stopped — none of it in the first frame after", async () => {
    for (const state of ["suspended", "interrupted"]) {
      const sent: { at: number; pcm: Int16Array; reset?: boolean }[] = [];
      const { s, a } = await make(async (f) => {
        const x = f as { at: number; pcm: Int16Array; reset?: boolean };
        sent.push({ at: x.at, pcm: x.pcm, ...(x.reset ? { reset: true } : {}) });
      });
      const ctx = a.ctxs[0]!;
      // The real processor, its posts to the sender's node; 48 kHz in render quanta of 128 frames.
      const { p, scope, posted } = loadTap((m) => a.nodes[0]!.port.onmessage!({ data: m }));
      const quantum = (v: number) => {
        p.process([[Float32Array.from({ length: 128 }, () => v)]]);
        scope.currentFrame += 128;
      };
      // Before: positive sound to frame 53,120 (the review's case) — 12 blocks of 4096 posted, 3,968 frames kept.
      while (scope.currentFrame < 53_120) quantum(0.5);
      expect(posted).toHaveLength(12);
      ctx.currentTime = 53_120 / 48_000;
      (ctx as unknown as { become: (s: string) => void }).become(state);
      (ctx as unknown as { become: (s: string) => void }).become("running");
      // After: the clock stood still — the frames go on from 53,120; negative sound for two seconds.
      while (scope.currentFrame < 53_120 + 96_000) quantum(-0.25);
      await waitFor(() => sent.some((x) => x.reset), `a frame after ${state}`);
      await new Promise((r) => setTimeout(r, 10));
      // The worklet's block across the stop did hold both sides (frames 49,152–53,119 then the sound after).
      expect(posted[12]!.frame).toBe(49_152);
      expect(posted[12]!.data.slice(0, 3968).every((v) => v === 0.5)).toBe(true);
      expect(posted[12]!.data[3968]).toBe(-0.25);
      // The first frame after it says `reset` and starts at the first whole output sample at or after the stop — 17,707
      // (not 16,384, the block's start) — with not one sample of the sound before (all of it ≤ 0; before, > 0).
      const first = sent.findIndex((x) => x.reset);
      expect(sent[first]!.at).toBe(17_707);
      expect(sent[first]!.pcm.length).toBeGreaterThan(0);
      expect(sent[first]!.pcm.every((v) => v <= 0)).toBe(true);
      expect(sent.filter((x) => x.reset)).toHaveLength(1);
      // Before it, only sound from before the stop, all of it sent before it ended (to 16,000: the rest was being built).
      expect(
        sent.slice(0, first).every((x) => x.at + x.pcm.length <= 17_707 && x.pcm.every((v) => v >= 0)),
      ).toBe(true);
      // After it, only sound from after.
      expect(sent.slice(first).every((x) => x.pcm.every((v) => v <= 0))).toBe(true);
      s.stop();
    }
  });

  it("a worklet that cannot load: the tap is off, nothing else happens", async () => {
    const a = fakeAudio({ addModuleFails: true });
    const { LiveSender } = await import("../src/meeting/live.js");
    const send = vi.fn(async () => ({}));
    const s = new LiveSender({
      ctx: new a.FakeCtx() as unknown as AudioContext,
      stream: {} as MediaStream,
      send,
    });
    s.start();
    await waitFor(() => s.state === "off", "off");
    expect(a.nodes).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("in the recorder", () => {
  function recorders() {
    const made: { state: string; stream: unknown; stop: () => void }[] = [];
    class FakeRecorder {
      state = "inactive";
      constructor(readonly stream: unknown) {}
      ondataavailable?: (e: { data: Blob }) => void;
      onstop?: () => void;
      start() {
        made.push(this);
        this.state = "recording";
      }
      stop() {
        this.state = "inactive";
        setTimeout(() => {
          this.ondataavailable?.({ data: new Blob(["piece"]) });
          this.onstop?.();
        }, 0);
      }
    }
    vi.stubGlobal("MediaRecorder", FakeRecorder);
    return made;
  }
  const track = () => {
    const ls: (() => void)[] = [];
    return {
      readyState: "live",
      addEventListener: (ev: string, fn: () => void) => ev === "ended" && ls.push(fn),
      stop: vi.fn(),
      end: () => ls.forEach((f) => f()),
    };
  };
  const opts = { conversationId: "m1", session: "s1", pieceSeconds: 30, maxSeconds: 7200 };
  /** A capture as `capture.ts` hands it over: the mix is a stream of its own, never a source's. */
  const mixed = (ctx: unknown, mode: "tab_mic" | "system_mic" | "system") => {
    const share = track();
    const mic = track();
    const mix = track();
    const stream = { getAudioTracks: () => [mix], getTracks: () => [mix] };
    const withMic = mode !== "system";
    const levels = () => ({ mic: withMic ? 0.1 : null, tab: 0.1 });
    const cap = { mode, stream, mic: withMic ? mic : null, tab: share, levels, close: vi.fn(), context: ctx };
    return { cap: cap as unknown as Capture, stream, share, mic };
  };

  it("microphone: the meter's context is tapped after the first start; each piece's start is noted; 회의 종료 stops it at once", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const a = fakeAudio();
    recorders();
    const { recorder } = await import("../src/meeting/recorder.js");
    const mic = track();
    recorder.begin({ getAudioTracks: () => [mic], getTracks: () => [mic] } as unknown as MediaStream, opts);
    await waitFor(() => a.nodes.length === 1, "the tap");
    a.second(0);
    a.second(48_000);
    await waitFor(() => calls.live.mock.calls.length === 1, "a frame");
    const at = (c: unknown[]) => c[1] as { seq: number; sample: number; at: number };
    expect([
      calls.live.mock.calls[0]![0],
      at(calls.live.mock.calls[0]!).seq,
      at(calls.live.mock.calls[0]!).sample,
    ]).toEqual(["m1", 1, 0]);
    expect(calls.live.mock.calls[0]![2]).toBe("s1");
    // Piece 2 starts at 30 s (the context's clock says so too).
    a.ctxs[0]!.currentTime = 30;
    await vi.advanceTimersByTimeAsync(30_000);
    a.second(30 * 48_000);
    a.second(31 * 48_000);
    const piece2 = () => calls.live.mock.calls.filter((c) => at(c).seq === 2);
    await waitFor(() => piece2().length === 1, "piece 2's frame");
    expect(at(piece2()[0]!)).toMatchObject({ seq: 2, sample: 0, at: 30 * 16_000 });
    const sentBefore = calls.live.mock.calls.length;
    const done = recorder.finish();
    // Stopped the moment the recording is being finished: nothing more, even before the last upload.
    expect(a.nodes[0]!.port.postMessage).toHaveBeenCalledWith("stop");
    a.second(32 * 48_000);
    a.second(33 * 48_000);
    await vi.advanceTimersByTimeAsync(100);
    await done;
    expect(calls.live.mock.calls).toHaveLength(sentBefore);
    expect(recorder.snapshot()!.phase).toBe("done");
    // PR #293 r1 P3: the ended recording keeps no sender.
    expect((recorder as unknown as { current: { live: unknown } }).current.live).toBeNull();
  });

  it("a tap that fails never touches the recording: its pieces go up and it finishes normally", async () => {
    // A fake clock moves the pieces (PR #293 r3: no real timer — CI's "never happened: two pieces").
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    fakeAudio({ addModuleFails: true });
    recorders();
    const { recorder } = await import("../src/meeting/recorder.js");
    const mic = track();
    recorder.begin({ getAudioTracks: () => [mic], getTracks: () => [mic] } as unknown as MediaStream, {
      ...opts,
      conversationId: "m-fail",
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(recorder.snapshot()!.pieces).toBe(2);
    const done = recorder.finish();
    await vi.advanceTimersByTimeAsync(100);
    await done;
    const st = recorder.snapshot()!;
    expect(st.phase).toBe("done");
    const mine = (c: unknown[]) => c[0] === "m-fail";
    expect(calls.finish.mock.calls.filter(mine).map((c) => c[1])).toEqual([2]);
    // Both pieces go up (under the fake clock piece 1's `onstop` may come after piece 2's — its upload a moment later).
    const seqs = () => [...new Set(calls.upload.mock.calls.filter(mine).map((c) => c[1] as number))].sort();
    await waitFor(() => seqs().length === 2, "both pieces up");
    expect(seqs()).toEqual([1, 2]);
    expect(calls.stop).not.toHaveBeenCalled();
    expect(calls.live).not.toHaveBeenCalled();
  });

  it("tab + microphone: the mix is tapped in the capture's context; the tab's end keeps it going; the microphone's end stops it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const a = fakeAudio();
    const made = recorders();
    const { recorder } = await import("../src/meeting/recorder.js");
    const ctx = new a.FakeCtx();
    const { cap, stream, share: tab, mic } = mixed(ctx, "tab_mic");
    recorder.begin(cap, opts);
    await waitFor(() => a.nodes.length === 1, "the tap");
    // The very stream the recorder records.
    expect(made[0]!.stream).toBe(stream);
    expect(ctx.sources).toHaveLength(1);
    expect(ctx.sources[0]).toBe(stream);
    // The capture's own context, not a new one (no meter in the tab modes).
    expect(a.ctxs).toHaveLength(1);
    tab.end();
    a.second(0);
    a.second(48_000);
    await waitFor(() => calls.live.mock.calls.length === 1, "still sending");
    expect(a.nodes[0]!.port.postMessage).not.toHaveBeenCalledWith("stop");
    mic.end();
    await vi.advanceTimersByTimeAsync(100);
    expect(a.nodes[0]!.port.postMessage).toHaveBeenCalledWith("stop");
  });

  it("#301 T7: the system's sound — the mix is tapped; with the microphone its share's end keeps it going, alone it stops it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    for (const mode of ["system_mic", "system"] as const) {
      const a = fakeAudio();
      const made = recorders();
      calls.live.mockClear();
      const { recorder } = await import("../src/meeting/recorder.js");
      const ctx = new a.FakeCtx();
      const { cap, stream, share, mic } = mixed(ctx, mode);
      recorder.begin(cap, opts);
      await waitFor(() => a.nodes.length === 1, "the tap");
      expect(made[0]!.stream).toBe(stream);
      expect(ctx.sources).toHaveLength(1);
      expect(ctx.sources[0]).toBe(stream);
      expect(a.ctxs).toHaveLength(1);
      a.second(0);
      a.second(48_000);
      await waitFor(() => calls.live.mock.calls.length === 1, "sending");
      share.end();
      await vi.advanceTimersByTimeAsync(100);
      const stop = expect(a.nodes[0]!.port.postMessage);
      if (mode === "system") stop.toHaveBeenCalledWith("stop");
      else {
        stop.not.toHaveBeenCalledWith("stop");
        a.second(2 * 48_000);
        a.second(3 * 48_000);
        await waitFor(() => calls.live.mock.calls.length > 1, "still sending");
        mic.end();
        await vi.advanceTimersByTimeAsync(100);
        expect(a.nodes[0]!.port.postMessage).toHaveBeenCalledWith("stop");
      }
    }
  });
});
