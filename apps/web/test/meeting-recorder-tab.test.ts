import { afterEach, expect, it, vi } from "vitest";
import type { Capture } from "../src/meeting/capture.js";

/**
 * #277 stage ②: the recorder with a tab capture — the end rules of each mode (lock L6, L8, review R2), a source that
 * ended while the meeting was being made (R1), the capture closed exactly once on every way a recording ends (R3), a
 * recorder that cannot start (R3), the page's own end code never kept over a refused finish (R7), and the levels (R4).
 * MediaRecorder, the tracks and the API are fakes; the microphone mode's own tests stay in meeting-recorder.test.ts.
 */
type Answer = (...args: unknown[]) => Promise<unknown>;
const calls = vi.hoisted(() => ({
  upload: vi.fn<Answer>(async () => ({})),
  finish: vi.fn<Answer>(async () => ({})),
  stop: vi.fn<Answer>(async () => ({})),
}));
const ApiError = vi.hoisted(
  () =>
    class ApiError extends Error {
      constructor(readonly status: number) {
        super(String(status));
      }
    },
);
vi.mock("../src/api.js", () => ({ meetingsApi: calls, ApiError, errorText: (e: unknown) => String(e) }));
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));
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

type FakeTrack = {
  readyState: "live" | "ended";
  addEventListener: (ev: string, fn: () => void) => void;
  stop: ReturnType<typeof vi.fn<() => void>>;
  /** The browser ends it (a closed tab, an unplugged microphone): `ended` to every listener. */
  end: () => void;
};
function track(): FakeTrack {
  const listeners: (() => void)[] = [];
  const t: FakeTrack = {
    readyState: "live",
    addEventListener: (ev, fn) => {
      if (ev === "ended") listeners.push(fn);
    },
    // As in the browser: stopping a track does not fire `ended`.
    stop: vi.fn<() => void>(() => {
      t.readyState = "ended";
    }),
    end: () => {
      t.readyState = "ended";
      for (const fn of listeners) fn();
    },
  };
  return t;
}

/** A tab capture as `capture.ts` hands it over: the mix (which never ends by itself) and the original tracks. */
function capture(mode: "tab" | "tab_mic" | "system" | "system_mic") {
  const tab = track();
  const mic = mode.endsWith("_mic") ? track() : null;
  const mix = track();
  const close = vi.fn(() => {
    tab.stop();
    mic?.stop();
    mix.stop();
  });
  const cap = {
    mode,
    stream: { getAudioTracks: () => [mix], getTracks: () => [mix] },
    mic,
    tab,
    levels: () => ({ mic: mic ? 0.2 : null, tab: 0.3 }),
    close,
  } as unknown as Capture;
  return { cap, tab, mic: mic!, mix, close };
}

/** MediaRecorder: its data and `onstop` a moment after `stop()`. `failAt`: the n-th `start()` throws. */
function recorders(o: { failAt?: number; silent?: boolean } = {}) {
  const made: unknown[] = [];
  let started = 0;
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    constructor() {
      made.push(this);
    }
    start() {
      if (++started === o.failAt) throw new Error("NotSupportedError");
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      if (o.silent) return;
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob(["piece"]) });
        this.onstop?.();
      }, 0);
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  return { made, started: () => started };
}

const opts = (id: string, more: Partial<{ pieceSeconds: number; maxSeconds: number }> = {}) => ({
  conversationId: id,
  session: "s",
  pieceSeconds: 30,
  maxSeconds: 7200,
  ...more,
});
const fake = () => vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
/** The n-th upload asked, and what follows its answer run (its retry's wait begun). */
async function waitForUpload(n: number): Promise<void> {
  await waitFor(() => calls.upload.mock.calls.length === n, `upload ${n}`);
  for (let i = 0; i < 5; i++) await new Promise<void>((r) => setImmediate(r));
}
const seqs = () => calls.upload.mock.calls.map((x) => x[1]);

it("tab + microphone: the tab's end is noted once and the recording goes on; the microphone's end finishes; closed once", async () => {
  fake();
  recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("tab_mic");
  recorder.begin(f.cap, opts("tm"));
  const started = recorder.snapshot()!.startedAt;
  expect(recorder.snapshot()).toMatchObject({ source: "tab_mic", tabLostAt: null, phase: "recording" });
  await vi.advanceTimersByTimeAsync(10_000);
  f.tab.end();
  expect(recorder.snapshot()!.tabLostAt! - started).toBe(10_000);
  // The same end again: still the first moment, and the recording goes on.
  await vi.advanceTimersByTimeAsync(5_000);
  f.tab.end();
  expect(recorder.snapshot()!.tabLostAt! - started).toBe(10_000);
  expect(recorder.snapshot()!.phase).toBe("recording");
  expect(f.close).not.toHaveBeenCalled();
  // The next piece is still cut and sent (with the microphone alone in it).
  await vi.advanceTimersByTimeAsync(16_000);
  await waitFor(() => calls.upload.mock.calls.length === 1, "piece 1 sent");
  expect(recorder.snapshot()!.pieces).toBe(2);
  // Then the microphone ends: the meeting stops as it always did — the capture closed once, at the very end.
  f.mic.end();
  expect(recorder.snapshot()).toMatchObject({ phase: "finishing", endCode: "meeting_mic_lost" });
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(calls.finish).toHaveBeenCalledTimes(1);
  expect(calls.finish).toHaveBeenCalledWith("tm", 2, "s");
  expect(calls.stop).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(f.mix.stop).toHaveBeenCalled();
  // The note stays once the recording is over.
  expect(recorder.snapshot()!.tabLostAt! - started).toBe(10_000);
});

it("the tab alone: its end finishes normally — once, nothing sent after it, never stopped", async () => {
  fake();
  const r = recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("tab");
  recorder.begin(f.cap, opts("t"));
  await vi.advanceTimersByTimeAsync(35_000);
  await waitFor(() => calls.upload.mock.calls.length === 1, "piece 1 sent");
  f.tab.end();
  f.tab.end();
  expect(recorder.snapshot()).toMatchObject({
    phase: "finishing",
    endCode: "meeting_tab_lost",
    tabLostAt: null,
  });
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  const made = r.made.length;
  // A long while after: no other piece, no other request.
  await vi.advanceTimersByTimeAsync(120_000);
  expect(seqs()).toEqual([1, 2]);
  expect(r.made.length).toBe(made);
  expect(calls.finish).toHaveBeenCalledTimes(1);
  expect(calls.finish).toHaveBeenCalledWith("t", 2, "s");
  expect(calls.stop).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(recorder.snapshot()).toMatchObject({ phase: "done", endCode: "meeting_tab_lost" });
});

it("ends after the end began, and those of a replaced recording, change nothing", async () => {
  fake();
  recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  // 회의 종료 first: the tab's and the microphone's ends that follow are the finish's own closing.
  const a = capture("tab_mic");
  recorder.begin(a.cap, opts("a"));
  const p = recorder.finish();
  a.tab.end();
  a.mic.end();
  expect(recorder.snapshot()).toMatchObject({ phase: "finishing", endCode: null, tabLostAt: null });
  await vi.advanceTimersByTimeAsync(100);
  await p;
  expect(recorder.snapshot()).toMatchObject({ phase: "done", endCode: null, tabLostAt: null });
  expect(a.close).toHaveBeenCalledTimes(1);
  expect(calls.stop).not.toHaveBeenCalled();
  // Replaced: closed at once; its tab's end later neither finishes it nor touches the new one.
  const b = capture("tab");
  const c = capture("tab_mic");
  recorder.begin(b.cap, opts("b"));
  recorder.begin(c.cap, opts("c"));
  expect(b.close).toHaveBeenCalledTimes(1);
  b.tab.end();
  await vi.advanceTimersByTimeAsync(100);
  expect(calls.finish.mock.calls.filter((x) => x[0] === "b")).toEqual([]);
  expect(recorder.snapshot()).toMatchObject({ conversationId: "c", phase: "recording", tabLostAt: null });
  expect(b.close).toHaveBeenCalledTimes(1);
  expect(c.close).not.toHaveBeenCalled();
});

it("review R1: a tab that ended while the meeting was made — the tab alone finishes with nothing recorded", async () => {
  fake();
  const r = recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const { startMeeting } = await import("../src/meeting/Meeting.js");
  const f = capture("tab");
  // The meeting's creation answers late; the tab is closed meanwhile (no listener yet: the event itself is missed).
  let answer!: (v: { id: string }) => void;
  const started = startMeeting("tab", {
    open: async () => f.cap,
    make: () => new Promise<{ id: string }>((res) => (answer = res)),
    hand: (source, m) => recorder.begin(source, opts(m.id)),
  });
  await waitFor(() => !!answer, "create asked");
  f.tab.end();
  answer({ id: "r1" });
  await started;
  expect(r.made).toHaveLength(0);
  expect(recorder.snapshot()).toMatchObject({ conversationId: "r1", endCode: "meeting_tab_lost" });
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  // Two hours on: no limit timer, no piece, nothing more sent.
  await vi.advanceTimersByTimeAsync(7_300_000);
  expect(r.made).toHaveLength(0);
  expect(calls.upload).not.toHaveBeenCalled();
  expect(calls.finish).toHaveBeenCalledTimes(1);
  expect(calls.finish).toHaveBeenCalledWith("r1", 0, "s");
  expect(calls.stop).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
});

it("review R1: with the microphone, a tab already ended is lost at 00:00 and the microphone records", async () => {
  fake();
  const r = recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const { startMeeting } = await import("../src/meeting/Meeting.js");
  const f = capture("tab_mic");
  let answer!: (v: { id: string }) => void;
  const started = startMeeting("tab_mic", {
    open: async () => f.cap,
    make: () => new Promise<{ id: string }>((res) => (answer = res)),
    hand: (source, m) => recorder.begin(source, opts(m.id)),
  });
  await waitFor(() => !!answer, "create asked");
  await vi.advanceTimersByTimeAsync(2_000);
  f.tab.end();
  answer({ id: "r1m" });
  await started;
  const s = recorder.snapshot()!;
  expect(s).toMatchObject({ phase: "recording", endCode: null, pieces: 1 });
  expect(s.tabLostAt).toBe(s.startedAt);
  expect(r.made).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(31_000);
  await waitFor(() => calls.upload.mock.calls.length === 1, "piece 1 sent");
  expect(f.close).not.toHaveBeenCalled();
  void recorder.finish();
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(f.close).toHaveBeenCalledTimes(1);
});

it("review R1: a microphone already ended at the handover stops the meeting as a lost microphone", async () => {
  fake();
  const r = recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("tab_mic");
  f.mic.readyState = "ended";
  recorder.begin(f.cap, opts("m0"));
  expect(r.made).toHaveLength(0);
  expect(recorder.snapshot()).toMatchObject({ phase: "finishing", endCode: "meeting_mic_lost" });
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(calls.finish).toHaveBeenCalledWith("m0", 0, "s");
  expect(f.close).toHaveBeenCalledTimes(1);
});

it("review R3: every way a tab recording ends closes its capture exactly once — each track stopped once", async () => {
  fake();
  const { recorder } = await import("../src/meeting/recorder.js");
  // The capture's close, and the stops of the mix's and the tab's tracks: the recorder never stops the mix's track
  // itself — only the capture does, once (review r1 P2).
  const once = (x: ReturnType<typeof capture>) => [
    x.close.mock.calls.length,
    x.mix.stop.mock.calls.length,
    x.tab.stop.mock.calls.length,
  ];
  const closes: Record<string, number[]> = {};
  // The limit.
  recorders();
  let f = capture("tab_mic");
  recorder.begin(f.cap, opts("limit", { pieceSeconds: 30, maxSeconds: 60 }));
  await vi.advanceTimersByTimeAsync(60_100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "limit done");
  closes.limit = once(f);
  // An upload that keeps failing (a permanent refusal).
  calls.upload.mockRejectedValueOnce(new ApiError(400));
  f = capture("tab");
  recorder.begin(f.cap, opts("upload"));
  await vi.advanceTimersByTimeAsync(30_100);
  await waitFor(() => recorder.snapshot()?.phase === "failed", "upload failed");
  expect(recorder.snapshot()).toMatchObject({
    endCode: "meeting_upload_failed",
    stoppedAs: "meeting_upload_failed",
  });
  await vi.advanceTimersByTimeAsync(100);
  closes.upload = once(f);
  // The last piece's data never coming.
  recorders({ silent: true });
  f = capture("tab");
  recorder.begin(f.cap, opts("silent"));
  const p = recorder.finish();
  await vi.advanceTimersByTimeAsync(3_100);
  await p;
  // Review r1 P3: the server is told `mic_lost` as before; the tab mode's own words name no microphone.
  expect(recorder.snapshot()).toMatchObject({
    phase: "failed",
    endCode: "meeting_last_data_lost",
    stoppedAs: "meeting_mic_lost",
  });
  expect(calls.stop).toHaveBeenCalledWith("silent", "mic_lost");
  closes.lastData = once(f);
  // Replaced.
  recorders();
  f = capture("tab_mic");
  recorder.begin(f.cap, opts("old"));
  const next = capture("tab");
  recorder.begin(next.cap, opts("new"));
  await vi.advanceTimersByTimeAsync(100);
  closes.replaced = once(f);
  // 회의 종료 (two `release()` calls on the way: the last data in hand, then everything sent).
  const q = recorder.finish();
  await vi.advanceTimersByTimeAsync(100);
  await q;
  closes.button = once(next);
  const all = [1, 1, 1];
  expect(closes).toEqual({ limit: all, upload: all, lastData: all, replaced: all, button: all });
});

it("review R3: a recorder that cannot start ends the meeting the way a failed start does — tab or microphone", async () => {
  fake();
  // The tab modes' first piece.
  recorders({ failAt: 1 });
  let { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("tab");
  recorder.begin(f.cap, opts("st"));
  expect(recorder.snapshot()).toMatchObject({
    phase: "finishing",
    endCode: "meeting_capture_failed",
    pieces: 0,
  });
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(calls.finish).toHaveBeenCalledWith("st", 0, "s");
  expect(f.close).toHaveBeenCalledTimes(1);
  // The microphone mode keeps its code (lock L2).
  vi.resetModules();
  vi.clearAllMocks();
  recorders({ failAt: 1 });
  ({ recorder } = await import("../src/meeting/recorder.js"));
  const t = track();
  recorder.begin({ getAudioTracks: () => [t], getTracks: () => [t] } as unknown as MediaStream, opts("sm"));
  expect(recorder.snapshot()!.endCode).toBe("meeting_mic_lost");
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(calls.finish).toHaveBeenCalledWith("sm", 0, "s");
  expect(t.stop).toHaveBeenCalledTimes(1);
});

it("review R3: the next piece failing to start — the piece before it is still sent, as the last one", async () => {
  fake();
  recorders({ failAt: 2 });
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("tab_mic");
  recorder.begin(f.cap, opts("rot"));
  await vi.advanceTimersByTimeAsync(30_000);
  expect(recorder.snapshot()).toMatchObject({
    phase: "finishing",
    endCode: "meeting_capture_failed",
    pieces: 1,
  });
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(seqs()).toEqual([1]);
  expect((calls.upload.mock.calls[0]![2] as Blob).size).toBeGreaterThan(0);
  expect(calls.finish).toHaveBeenCalledWith("rot", 1, "s");
  expect(f.close).toHaveBeenCalledTimes(1);
});

it("review R7: a refused finish never keeps the page's own end code — it says the sending failed", async () => {
  fake();
  recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  calls.finish.mockRejectedValueOnce(new ApiError(409));
  const f = capture("tab");
  recorder.begin(f.cap, opts("rf"));
  f.tab.end();
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "failed", "failed");
  expect(recorder.snapshot()).toMatchObject({
    endCode: "meeting_upload_failed",
    stoppedAs: "meeting_upload_failed",
  });
  expect(calls.stop).toHaveBeenCalledWith("rf", "upload_failed");
  expect(f.close).toHaveBeenCalledTimes(1);
});

it("review r2: a refused finish after the microphone's end or the limit — the panel says the sending failed, as the server does", async () => {
  fake();
  recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const { endText } = await import("../src/meeting/Meeting.js");
  const server = { status: "stopped", errorCode: "meeting_upload_failed" } as never;
  // Tab + microphone: the microphone ends, the last piece goes up, the finish is refused, the stop is taken.
  calls.finish.mockRejectedValueOnce(new ApiError(409));
  const f = capture("tab_mic");
  recorder.begin(f.cap, opts("mf"));
  await vi.advanceTimersByTimeAsync(10_000);
  f.mic.end();
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "failed", "failed");
  expect(seqs()).toEqual([1]);
  expect(calls.stop).toHaveBeenCalledTimes(1);
  expect(calls.stop).toHaveBeenCalledWith("mf", "upload_failed");
  expect(recorder.snapshot()).toMatchObject({
    endCode: "meeting_upload_failed",
    stoppedAs: "meeting_upload_failed",
  });
  expect(endText(recorder.snapshot(), server)).toContain("녹음 조각을 계속 보내지 못해");
  expect(endText(recorder.snapshot(), server)).not.toContain("마이크");
  // The tab alone, ended by the two-hour limit: the same.
  calls.finish.mockRejectedValueOnce(new ApiError(409));
  const g = capture("tab");
  recorder.begin(g.cap, opts("lf", { pieceSeconds: 30, maxSeconds: 60 }));
  await vi.advanceTimersByTimeAsync(60_100);
  await waitFor(() => recorder.snapshot()?.phase === "failed", "failed");
  expect(recorder.snapshot()).toMatchObject({
    endCode: "meeting_upload_failed",
    stoppedAs: "meeting_upload_failed",
  });
  expect(endText(recorder.snapshot(), server)).toContain("녹음 조각을 계속 보내지 못해");
  // The microphone mode keeps its code (lock L2): the microphone's end, then a refused finish.
  calls.finish.mockRejectedValueOnce(new ApiError(409));
  const t = track();
  recorder.begin({ getAudioTracks: () => [t], getTracks: () => [t] } as unknown as MediaStream, opts("mm"));
  t.end();
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "failed", "failed");
  expect(recorder.snapshot()!.endCode).toBe("meeting_mic_lost");
});

it("review R4: the tab modes' levels come from the capture (no meter of the recorder's own); the microphone's as before", async () => {
  fake();
  recorders();
  const made = vi.fn();
  vi.stubGlobal(
    "AudioContext",
    class {
      constructor() {
        made();
      }
      createAnalyser() {
        return { fftSize: 0, getFloatTimeDomainData: (b: Float32Array) => b.fill(0.5) };
      }
      createMediaStreamSource() {
        return { connect() {} };
      }
      close = async () => {};
    },
  );
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("tab_mic");
  recorder.begin(f.cap, opts("lv"));
  expect(made).not.toHaveBeenCalled();
  expect(recorder.level("lv")).toBeNull();
  expect(recorder.levels("lv")).toEqual({ mic: 0.2, tab: 0.3 });
  expect(recorder.levels("other")).toBeNull();
  void recorder.finish();
  expect(recorder.levels("lv")).toBeNull();
  await vi.advanceTimersByTimeAsync(100);
  // The microphone mode: its own meter, a number, no levels.
  const t = track();
  recorder.begin({ getAudioTracks: () => [t], getTracks: () => [t] } as unknown as MediaStream, opts("mic"));
  expect(made).toHaveBeenCalledTimes(1);
  expect(recorder.level("mic")).toBeCloseTo(0.5);
  expect(recorder.levels("mic")).toBeNull();
  expect(recorder.snapshot()).toMatchObject({ source: "mic", tabLostAt: null });
});

it("#301 T5, T6: the system's sound alone — its end finishes normally, once; ended already at the handover: nothing recorded", async () => {
  fake();
  const r = recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("system");
  recorder.begin(f.cap, opts("s"));
  await vi.advanceTimersByTimeAsync(35_000);
  await waitFor(() => calls.upload.mock.calls.length === 1, "piece 1 sent");
  f.tab.end();
  f.tab.end();
  void recorder.finish();
  expect(recorder.snapshot()).toMatchObject({
    source: "system",
    phase: "finishing",
    endCode: "meeting_system_lost",
    tabLostAt: null,
  });
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(seqs()).toEqual([1, 2]);
  expect(calls.finish.mock.calls).toEqual([["s", 2, "s"]]);
  expect(calls.stop).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
  // The share ended while the meeting was being made: no recorder made, finished with number 0.
  const made = r.made.length;
  const g = capture("system");
  g.tab.readyState = "ended";
  recorder.begin(g.cap, opts("s0"));
  await waitFor(() => recorder.snapshot()?.phase === "done", "done at once");
  expect(recorder.snapshot()).toMatchObject({ endCode: "meeting_system_lost", tabLostAt: null, pieces: 0 });
  expect(r.made).toHaveLength(made);
  expect(calls.finish).toHaveBeenLastCalledWith("s0", 0, "s");
  expect(calls.stop).not.toHaveBeenCalled();
  expect(g.close).toHaveBeenCalledTimes(1);
});

it("#301 T5, T6: the system's sound with the microphone — its end noted once and the recording goes on; the microphone's end finishes; a replaced one changes nothing", async () => {
  fake();
  recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const f = capture("system_mic");
  recorder.begin(f.cap, opts("sm"));
  const started = recorder.snapshot()!.startedAt;
  await vi.advanceTimersByTimeAsync(10_000);
  f.tab.end();
  await vi.advanceTimersByTimeAsync(5_000);
  f.tab.end();
  expect(recorder.snapshot()).toMatchObject({ phase: "recording", endCode: null, source: "system_mic" });
  expect(recorder.snapshot()!.tabLostAt! - started).toBe(10_000);
  expect(f.close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(16_000);
  await waitFor(() => calls.upload.mock.calls.length === 1, "piece 1 sent");
  f.mic.end();
  expect(recorder.snapshot()).toMatchObject({ phase: "finishing", endCode: "meeting_mic_lost" });
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "done");
  expect(calls.finish.mock.calls).toEqual([["sm", 2, "s"]]);
  expect(calls.stop).not.toHaveBeenCalled();
  expect(f.close).toHaveBeenCalledTimes(1);
  // Ended already at the handover: lost at 00:00, the microphone records. Then replaced: its late ends do nothing.
  const g = capture("system_mic");
  g.tab.readyState = "ended";
  recorder.begin(g.cap, opts("sm0"));
  const s = recorder.snapshot()!;
  expect(s).toMatchObject({ phase: "recording", pieces: 1, endCode: null });
  expect(s.tabLostAt).toBe(s.startedAt);
  const next = capture("system");
  recorder.begin(next.cap, opts("sn"));
  g.tab.end();
  g.mic.end();
  expect(g.close).toHaveBeenCalledTimes(1);
  expect(recorder.snapshot()).toMatchObject({ conversationId: "sn", phase: "recording", tabLostAt: null });
  expect(calls.finish).toHaveBeenCalledTimes(1);
});

it("#301 T9: a piece's answer lost — the same piece again; four in a row, or a refusal (403, 409): failed, stopped, closed", async () => {
  fake();
  recorders();
  const { recorder } = await import("../src/meeting/recorder.js");
  const lost = () => new TypeError("Failed to fetch");
  calls.upload.mockRejectedValueOnce(lost());
  let f = capture("system_mic");
  recorder.begin(f.cap, opts("l1"));
  await vi.advanceTimersByTimeAsync(30_100);
  await waitForUpload(1);
  await vi.advanceTimersByTimeAsync(1_000);
  await waitForUpload(2);
  const [a, b] = calls.upload.mock.calls;
  expect([b![0], b![1], b![2], b![4]]).toEqual([a![0], a![1], a![2], a![4]]);
  expect(recorder.snapshot()!.phase).toBe("recording");
  const p = recorder.finish();
  await vi.advanceTimersByTimeAsync(100);
  await p;
  expect(recorder.snapshot()!.phase).toBe("done");
  expect(calls.stop).not.toHaveBeenCalled();
  for (const [id, error, tries] of [
    ["l4", lost(), 4],
    ["r403", new ApiError(403), 1],
    ["r409", new ApiError(409), 1],
  ] as const) {
    calls.upload.mockReset().mockRejectedValue(error);
    calls.stop.mockClear();
    f = capture("system");
    recorder.begin(f.cap, opts(id));
    await vi.advanceTimersByTimeAsync(30_100);
    for (const [n, ms] of [1000, 3000, 9000].slice(0, tries - 1).entries()) {
      await waitForUpload(n + 1);
      await vi.advanceTimersByTimeAsync(ms);
    }
    await waitFor(() => recorder.snapshot()?.phase === "failed", `${id} failed`);
    expect(calls.upload.mock.calls.map((x) => x[1])).toEqual(Array(tries).fill(1));
    expect(recorder.snapshot()).toMatchObject({ endCode: "meeting_upload_failed" });
    expect(calls.stop.mock.calls).toEqual([[id, "upload_failed"]]);
    expect(f.close).toHaveBeenCalledTimes(1);
  }
  calls.upload.mockReset().mockResolvedValue({});
});

it("#301 T9: the finish's answer lost — said as a failed sending, one stop; leaving the page asks while it records or finishes", async () => {
  fake();
  recorders();
  const win = new EventTarget();
  vi.stubGlobal("window", win);
  const asks = () => {
    const e = new Event("beforeunload", { cancelable: true });
    win.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const { recorder } = await import("../src/meeting/recorder.js");
  expect(asks()).toBe(false);
  let fail!: (e: unknown) => void;
  calls.finish.mockImplementationOnce(() => new Promise((_, j) => (fail = j)));
  const f = capture("system");
  recorder.begin(f.cap, opts("fl"));
  expect(asks()).toBe(true);
  const p = recorder.finish();
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => !!fail, "finish asked");
  expect(recorder.snapshot()!.phase).toBe("finishing");
  expect(asks()).toBe(true);
  fail(new TypeError("Failed to fetch"));
  await p;
  expect(recorder.snapshot()).toMatchObject({ phase: "failed", endCode: "meeting_upload_failed" });
  expect(calls.stop.mock.calls).toEqual([["fl", "upload_failed"]]);
  expect(f.close).toHaveBeenCalledTimes(1);
  expect(asks()).toBe(false);
});
