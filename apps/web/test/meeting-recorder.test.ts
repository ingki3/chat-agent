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

it("a replaced recording's last callback never sends under the new meeting's session", async () => {
  const f = setup();
  const { recorder } = await import("../src/meeting/recorder.js");
  const a = f.stream();
  const b = f.stream();
  const opts = { pieceSeconds: 30, maxSeconds: 7200 };
  recorder.begin(a.stream, { ...opts, conversationId: "meetingA", session: "sessionA" });
  a.capture();
  recorder.begin(b.stream, { ...opts, conversationId: "meetingB", session: "sessionB" });
  b.capture();
  await new Promise((r) => setTimeout(r, 40));
  const before = calls.upload.mock.calls.map((x) => [x[0], x[3]]);
  expect(before).not.toContainEqual(["meetingB", "sessionB"]);
  await recorder.finish();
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
  for (let i = 0; i < 8 && !release; i++) await new Promise<void>((r) => setImmediate(r));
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
  recorder.begin(a.stream, {
    pieceSeconds: 30,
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
  for (let i = 0; i < 100 && recorder.snapshot()?.phase === "finishing"; i++)
    await new Promise<void>((r) => setImmediate(r));
  expect(recorder.snapshot()?.phase).toBe("done");
  expect(a.track.stop).toHaveBeenCalledTimes(1);
});
