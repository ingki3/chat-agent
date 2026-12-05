import { afterEach, expect, it, vi } from "vitest";

/**
 * 회의록 모드's recorder (#273, PR #274 review r1 — Codex's contract tests, ported): a replaced recording's late
 * callback never sends under the next meeting's session (P1-2); 회의 종료 closes the microphone even while the last
 * upload has not answered (P1-6); the two-hour limit warns, then finishes. MediaRecorder and the API are fakes.
 */
type Answer = (...args: unknown[]) => Promise<unknown>;
const calls = vi.hoisted(() => ({
  upload: vi.fn<Answer>(async () => ({})),
  finish: vi.fn<Answer>(async () => ({})),
  stop: vi.fn<Answer>(async () => ({})),
}));
vi.mock("../src/api.js", () => ({ meetingsApi: calls, ApiError: class extends Error {} }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
  vi.clearAllMocks();
});

/**
 * Waits (real turns of the event loop, not fake time) until `cond` holds: the recorder's work between timers — the
 * piece's hash (`crypto.subtle`), the mocked requests — takes as many turns as the machine needs (a CI shard took more
 * than a fixed few, review r4).
 */
async function waitFor(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 20_000 && !cond(); i++) await new Promise<void>((r) => setImmediate(r));
  if (!cond()) throw new Error(`never happened: ${what}`);
}

function setup() {
  const made: FakeRecorder[] = [];
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      made.push(this);
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      setTimeout(() => {
        this.ondataavailable?.({ data: new Blob(["first recording"]) });
        this.onstop?.();
      }, 0);
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  function stream() {
    let item: FakeRecorder | undefined;
    const track = {
      addEventListener() {},
      stop: vi.fn(() => {
        if (item?.state === "recording") item.stop();
      }),
    };
    return {
      stream: { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream,
      track,
      capture() {
        item = made.at(-1);
      },
    };
  }
  return { stream };
}

// Fake timers everywhere: no real wait, so no test depends on the machine's speed (a CI shard timed out, review r3).
it("a replaced recording's last callback never sends under the new meeting's session", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = setup();
  const { recorder } = await import("../src/meeting/recorder.js");
  const a = f.stream();
  const b = f.stream();
  const opts = { pieceSeconds: 30, maxSeconds: 7200 };
  recorder.begin(a.stream, { ...opts, conversationId: "meetingA", session: "sessionA" });
  a.capture();
  recorder.begin(b.stream, { ...opts, conversationId: "meetingB", session: "sessionB" });
  b.capture();
  await vi.advanceTimersByTimeAsync(40);
  const before = calls.upload.mock.calls.map((x) => [x[0], x[3]]);
  expect(before).not.toContainEqual(["meetingB", "sessionB"]);
  const done = recorder.finish();
  await vi.advanceTimersByTimeAsync(100);
  await waitFor(() => recorder.snapshot()?.phase === "done", "B done");
  await done;
  // Everything sent for B is B's own piece, under B's session; nothing of A's goes under B.
  for (const x of calls.upload.mock.calls) expect([x[0], x[3]]).toEqual(["meetingB", "sessionB"]);
  expect(a.track.stop).toHaveBeenCalledTimes(1);
});

it("회의 종료 closes the microphone even while the last upload has not answered", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = setup();
  const { recorder } = await import("../src/meeting/recorder.js");
  const a = f.stream();
  let release: (() => void) | undefined;
  calls.upload.mockImplementationOnce(
    () =>
      new Promise((r) => {
        release = () => r({});
      }),
  );
  recorder.begin(a.stream, {
    pieceSeconds: 30,
    maxSeconds: 7200,
    conversationId: "meetingA",
    session: "sessionA",
  });
  a.capture();
  const p = recorder.finish();
  await vi.advanceTimersByTimeAsync(16_000);
  await waitFor(() => !!release, "the last upload asked");
  const closed = a.track.stop.mock.calls.length;
  release?.();
  await p;
  expect(closed).toBe(1);
  expect(a.track.stop).toHaveBeenCalledTimes(1);
  expect(calls.finish).toHaveBeenCalledWith("meetingA", 1, "sessionA");
});

it("warns at 115 minutes and finishes at 120 minutes", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = setup();
  const { recorder } = await import("../src/meeting/recorder.js");
  const a = f.stream();
  // Long pieces: the limit's timers are the same, with a handful of rotations instead of 240.
  recorder.begin(a.stream, {
    pieceSeconds: 1800,
    maxSeconds: 7200,
    conversationId: "limit",
    session: "session-limit",
  });
  a.capture();
  await vi.advanceTimersByTimeAsync(6_899_999);
  expect(recorder.snapshot()?.nearLimit).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(recorder.snapshot()?.nearLimit).toBe(true);
  await vi.advanceTimersByTimeAsync(300_010);
  await waitFor(() => recorder.snapshot()?.phase === "done", "the recording done");
  expect(recorder.snapshot()?.phase).toBe("done");
  expect(a.track.stop).toHaveBeenCalledTimes(1);
});

it("the last piece's data never coming: the microphone closes, the recording fails, the server is told once", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  class SilentRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = "recording";
    }
    // Never answers: no data, no `onstop`.
    stop() {
      this.state = "inactive";
    }
  }
  vi.stubGlobal("MediaRecorder", SilentRecorder);
  const { recorder } = await import("../src/meeting/recorder.js");
  const track = { addEventListener() {}, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  recorder.begin(stream, {
    pieceSeconds: 30,
    maxSeconds: 7200,
    conversationId: "meetingS",
    session: "sessionS",
  });
  const p = recorder.finish();
  await vi.advanceTimersByTimeAsync(3_100);
  await p;
  expect(recorder.snapshot()).toMatchObject({ phase: "failed", endCode: "meeting_mic_lost" });
  expect(track.stop).toHaveBeenCalledTimes(1);
  expect(calls.stop).toHaveBeenCalledTimes(1);
  expect(calls.stop).toHaveBeenCalledWith("meetingS", "mic_lost");
  expect(calls.finish).not.toHaveBeenCalled();
});

it("the shown length stops when the microphone closes, while the last upload still waits", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const f = setup();
  const { recorder } = await import("../src/meeting/recorder.js");
  const a = f.stream();
  let release: (() => void) | undefined;
  calls.upload.mockImplementationOnce(
    () =>
      new Promise((r) => {
        release = () => r({});
      }),
  );
  recorder.begin(a.stream, {
    pieceSeconds: 60,
    maxSeconds: 7200,
    conversationId: "meetingT",
    session: "sessionT",
  });
  a.capture();
  const started = recorder.snapshot()!.startedAt;
  await vi.advanceTimersByTimeAsync(30_000);
  const p = recorder.finish();
  const closedAt = recorder.snapshot()!.closedAt;
  expect(closedAt! - started).toBe(30_000);
  // The last upload takes 15 s more: the length stays 30 s.
  await vi.advanceTimersByTimeAsync(15_000);
  await waitFor(() => !!release, "the last upload asked");
  expect(recorder.snapshot()!.phase).toBe("finishing");
  expect(recorder.snapshot()!.closedAt! - started).toBe(30_000);
  release?.();
  await p;
  expect(recorder.snapshot()).toMatchObject({ phase: "done", closedAt });
});

// Last: it un-mocks the API module for itself (later imports would get the real one).
// Stage ③ (review R10): the panel no longer polls — its stream reconnects after a passing failure and stops only on a
// refusal for good (the same statuses the polling stopped on).
it("the panel's stream reconnects after a passing failure, and stops only on a refusal for good", async () => {
  vi.doUnmock("../src/api.js");
  const { ApiError } = await import("../src/api.js");
  const { MeetingFollow, MEETING_CHECK_MS, MEETING_RETRY_MS } = await import("../src/meeting/stream.js");
  for (const [error, again] of [
    [new TypeError("Failed to fetch"), true],
    [new ApiError(502, "unknown"), true],
    [new ApiError(403, "meeting_disabled"), false],
    [new ApiError(404, "not_found"), false],
  ] as const) {
    const opened: { onerror: ((e: Event) => void) | null; closed: boolean }[] = [];
    const timers: { fn: () => void; ms: number }[] = [];
    const phases: string[] = [];
    const f = new MeetingFollow("m", {
      open: () => {
        const es = { onerror: null, closed: false, addEventListener() {}, close: () => (es.closed = true) };
        opened.push(es);
        return es;
      },
      check: async () => ({
        ok: false,
        error,
        ...(error instanceof ApiError ? { status: error.status } : {}),
      }),
      onData: () => {},
      onState: (s) => phases.push(s.phase),
      setTimer: (fn, ms) => timers.push({ fn, ms }),
      clearTimer: () => {},
    });
    f.start();
    opened[0]!.onerror?.(new Event("error"));
    await new Promise((r) => setTimeout(r, 0));
    expect(opened[0]!.closed).toBe(true);
    if (again) {
      const retries = timers.filter((t) => t.ms !== MEETING_CHECK_MS);
      expect(retries.map((t) => t.ms)).toEqual([MEETING_RETRY_MS[0]]);
      retries[0]!.fn();
      expect(opened).toHaveLength(2);
    } else {
      expect(timers.filter((t) => t.ms !== MEETING_CHECK_MS)).toEqual([]);
      expect(phases.at(-1)).toBe("refused");
      expect(opened).toHaveLength(1);
    }
    f.stop();
  }
});
