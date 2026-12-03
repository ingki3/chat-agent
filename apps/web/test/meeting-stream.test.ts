import { afterEach, expect, it, vi } from "vitest";
import { meetingLines, type MeetingStreamEvent } from "@agentlee/shared";
import {
  MEETING_CHECK_MS,
  MEETING_RETRY_MS,
  MeetingFollow,
  meetingRetryMs,
  type MeetingFollowDeps,
} from "../src/meeting/stream.js";

/**
 * 회의록 모드's live panel (#273 stage ③): the stream follower (whole events replace what is shown, in the order of the
 * connection now; `end` and `evicted` are never followed by a reconnection; a failure reconnects after one look and a
 * growing wait; a refusal for good stops), the level meter (none without AudioContext; a failing meter never touches
 * the recording) and the list's following rule (the last line growing counts as a change).
 */

vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type FakeSource = {
  url: string;
  closed: boolean;
  onerror: ((e: Event) => void) | null;
  fire(type: string, data?: unknown): void;
  addEventListener(type: string, fn: (e: MessageEvent<string>) => void): void;
  close(): void;
};

const event = (version: number, text: string): MeetingStreamEvent => ({
  view: {
    conversationId: "m",
    status: "recording",
    startedAt: 0,
    endedAt: null,
    recordedSeconds: 30,
    expectedLastSeq: null,
    pieces: { received: 1, done: 1, failed: 0, missing: 0, pending: 0, waiting: 0 },
    transcribedUntilMs: 28_000,
    version,
    errorCode: null,
  },
  transcript: {
    version,
    liveTail: [],
    pieces: [
      {
        seq: 1,
        status: "done",
        errorCode: null,
        segments: [{ startMs: 0, endMs: 1000, text, speaker: 0 }],
      },
    ],
  },
});

function harness(check: MeetingFollowDeps["check"] = async () => ({ ok: true })) {
  const sources: FakeSource[] = [];
  const all: { fn: () => void; ms: number; cleared: boolean }[] = [];
  const signals: AbortSignal[] = [];
  const data: MeetingStreamEvent[] = [];
  const phases: string[] = [];
  let checks = 0;
  const f = new MeetingFollow("m 1", {
    open: (url) => {
      const listeners = new Map<string, ((e: MessageEvent<string>) => void)[]>();
      const s: FakeSource = {
        url,
        closed: false,
        onerror: null,
        fire(type, d) {
          if (type === "error") return s.onerror?.(new Event("error"));
          for (const fn of listeners.get(type) ?? [])
            fn({ data: JSON.stringify(d ?? {}) } as MessageEvent<string>);
        },
        addEventListener(type, fn) {
          listeners.set(type, [...(listeners.get(type) ?? []), fn]);
        },
        close() {
          s.closed = true;
        },
      };
      sources.push(s);
      return s;
    },
    check: async (signal) => {
      checks++;
      signals.push(signal);
      return check(signal);
    },
    onData: (ev) => data.push(ev),
    onState: (s) => phases.push(s.phase),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      all.push(t);
      return t;
    },
    clearTimer: (t) => {
      (t as { cleared: boolean }).cleared = true;
    },
  });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  return {
    f,
    sources,
    /** The reconnection timers (the looks' deadlines apart). */
    get timers() {
      return all.filter((t) => t.ms !== MEETING_CHECK_MS);
    },
    get deadlines() {
      return all.filter((t) => t.ms === MEETING_CHECK_MS);
    },
    signals,
    data,
    phases,
    checks: () => checks,
    tick,
  };
}

it("events replace the state in the order of the connection now; a closed connection's late event is dropped", async () => {
  const h = harness();
  h.f.start();
  expect(h.sources[0]!.url).toBe("/api/meetings/m%201/events");
  h.sources[0]!.fire("meeting", event(2, "둘"));
  // The same version again with other words (a view-only change, a mask): applied in order — never by version.
  h.sources[0]!.fire("meeting", event(2, "다시"));
  h.sources[0]!.fire("meeting", event(1, "낮은 버전도 지금 연결이면 적용"));
  expect(h.data.map((d) => d.transcript.pieces[0]!.segments[0]!.text)).toEqual([
    "둘",
    "다시",
    "낮은 버전도 지금 연결이면 적용",
  ]);
  // Not the shape: dropped.
  h.sources[0]!.fire("meeting", { view: 1 });
  expect(h.data).toHaveLength(3);
  // A failure: the source closed, one look, one timer; its late event is dropped.
  h.sources[0]!.fire("error");
  await h.tick();
  expect([h.sources[0]!.closed, h.checks(), h.timers.map((t) => t.ms)]).toEqual([true, 1, [1000]]);
  h.sources[0]!.fire("meeting", event(9, "늦은 것"));
  expect(h.data).toHaveLength(3);
  h.timers[0]!.fn();
  expect(h.sources).toHaveLength(2);
  h.sources[1]!.fire("meeting", event(3, "새 연결"));
  expect(h.data.at(-1)!.transcript.pieces[0]!.segments[0]!.text).toBe("새 연결");
  h.f.stop();
  expect(h.sources[1]!.closed).toBe(true);
});

it("reconnects after 1 → 3 → 9 → 30 s (then 30 s), back to 1 s once an event came", async () => {
  expect([0, 1, 2, 3, 4, 9].map(meetingRetryMs)).toEqual([1000, 3000, 9000, 30_000, 30_000, 30_000]);
  expect(MEETING_RETRY_MS).toEqual([1000, 3000, 9000, 30_000]);
  const h = harness(async () => ({ ok: false, error: new TypeError("Failed to fetch") }));
  h.f.start();
  for (let i = 0; i < 5; i++) {
    h.sources.at(-1)!.fire("error");
    await h.tick();
    h.timers.at(-1)!.fn();
  }
  expect(h.timers.map((t) => t.ms)).toEqual([1000, 3000, 9000, 30_000, 30_000]);
  expect(h.sources).toHaveLength(6);
  h.sources.at(-1)!.fire("meeting", event(1, "왔다"));
  h.sources.at(-1)!.fire("error");
  await h.tick();
  expect(h.timers.at(-1)!.ms).toBe(1000);
  h.f.stop();
});

it("`end`: closed, never reopened or asked; `evicted`: closed until 다시 보기; 401/403/404: stopped", async () => {
  const ended = harness();
  ended.f.start();
  ended.sources[0]!.fire("meeting", event(5, "끝"));
  ended.sources[0]!.fire("end");
  await ended.tick();
  expect([ended.sources[0]!.closed, ended.sources.length, ended.checks(), ended.timers.length]).toEqual([
    true,
    1,
    0,
    0,
  ]);
  expect(ended.phases.at(-1)).toBe("ended");
  // An error event after the end (the connection closing) changes nothing.
  ended.sources[0]!.fire("error");
  await ended.tick();
  expect([ended.checks(), ended.sources.length]).toEqual([0, 1]);

  const evicted = harness();
  evicted.f.start();
  evicted.sources[0]!.fire("evicted");
  evicted.sources[0]!.fire("error");
  await evicted.tick();
  expect([evicted.sources.length, evicted.checks(), evicted.timers.length]).toEqual([1, 0, 0]);
  expect(evicted.phases.at(-1)).toBe("evicted");
  evicted.f.reopen();
  expect(evicted.sources).toHaveLength(2);
  expect(evicted.sources[1]!.closed).toBe(false);
  evicted.f.stop();

  for (const status of [401, 403, 404]) {
    const refused = harness(async () => ({ ok: false, status, error: new Error(String(status)) }));
    refused.f.start();
    refused.sources[0]!.fire("error");
    await refused.tick();
    expect([refused.sources.length, refused.timers.length, refused.phases.at(-1)]).toEqual([1, 0, "refused"]);
  }
});

it("stopping while a look is under way: it is cancelled, nothing reopens", async () => {
  let answer!: (r: { ok: true }) => void;
  const h = harness(() => new Promise((r) => (answer = r)));
  h.f.start();
  h.sources[0]!.fire("error");
  expect(h.signals[0]!.aborted).toBe(false);
  h.f.stop();
  expect([h.signals[0]!.aborted, h.deadlines[0]!.cleared]).toEqual([true, true]);
  answer({ ok: true });
  await h.tick();
  expect([h.sources.length, h.timers.length]).toEqual([1, 0]);
});

it("a look that never answers is given up at its deadline: aborted, then the reconnection goes on", async () => {
  const h = harness(() => new Promise(() => {}));
  h.f.start();
  h.sources[0]!.fire("error");
  await h.tick();
  expect([h.checks(), h.timers.length, h.deadlines.map((d) => d.ms)]).toEqual([1, 0, [MEETING_CHECK_MS]]);
  h.deadlines[0]!.fn();
  await h.tick();
  expect(h.signals[0]!.aborted).toBe(true);
  expect([h.timers.map((t) => t.ms), h.phases.at(-1)]).toEqual([[MEETING_RETRY_MS[0]], "retrying"]);
  h.timers[0]!.fn();
  expect(h.sources).toHaveLength(2);
  // The new connection's events apply.
  h.sources[1]!.fire("meeting", event(4, "다시 연결"));
  expect(h.phases.at(-1)).toBe("live");
  h.f.stop();
});

it("an answered look clears its deadline", async () => {
  const h = harness(async () => ({ ok: true }));
  h.f.start();
  h.sources[0]!.fire("error");
  await h.tick();
  expect([h.deadlines[0]!.cleared, h.signals[0]!.aborted, h.timers.length]).toEqual([true, false, 1]);
  h.f.stop();
});

it("the level meter: none without AudioContext; a meter that fails never touches the recording or the microphone", async () => {
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  const track = () => ({ addEventListener() {}, stop: vi.fn() });
  const stream = (t: ReturnType<typeof track>) =>
    ({ getAudioTracks: () => [t], getTracks: () => [t] }) as unknown as MediaStream;
  const opts = { conversationId: "lv", session: "s", pieceSeconds: 60, maxSeconds: 7200 };
  const { recorder } = await import("../src/meeting/recorder.js");
  // No AudioContext (this test's environment): no meter, the recording as before.
  const a = track();
  recorder.begin(stream(a), opts);
  expect(recorder.level("lv")).toBeNull();
  expect(recorder.snapshot()!.phase).toBe("recording");
  // A working one: the RMS of what it hears; another meeting's id gets nothing.
  const closed = vi.fn(async () => {});
  vi.stubGlobal(
    "AudioContext",
    class {
      createAnalyser() {
        return {
          fftSize: 0,
          getFloatTimeDomainData: (b: Float32Array) => b.fill(0.5),
        };
      }
      createMediaStreamSource() {
        return { connect() {} };
      }
      close = closed;
    },
  );
  const b = track();
  recorder.begin(stream(b), opts);
  expect(a.stop).toHaveBeenCalled();
  expect(recorder.level("lv")).toBeCloseTo(0.5);
  expect(recorder.level("other")).toBeNull();
  // A meter that cannot be made: none, the recording goes on, the microphone still closes.
  vi.stubGlobal(
    "AudioContext",
    class {
      createAnalyser() {
        throw new Error("no analyser");
      }
      close = closed;
    },
  );
  const c = track();
  recorder.begin(stream(c), opts);
  expect(closed).toHaveBeenCalled();
  expect(recorder.level("lv")).toBeNull();
  expect(recorder.snapshot()!.phase).toBe("recording");
  vi.stubGlobal("fetch", async () => new Response("{}", { status: 500 }));
  void recorder.finish();
  await vi.waitFor(() => expect(c.stop).toHaveBeenCalled(), { timeout: 5000 });
});

it("the list follows a line that grows (its newest words), not only a new line", async () => {
  const { followKey, atBottom } = await import("../src/meeting/Meeting.js");
  const lines = (text: string, more = false) =>
    meetingLines({
      liveTail: [],
      pieces: [
        {
          seq: 1,
          status: "done",
          errorCode: null,
          segments: [
            { startMs: 0, endMs: 1, text: "처음", speaker: 0 },
            { startMs: 2, endMs: 3, text, speaker: 0 },
            ...(more ? [{ startMs: 4, endMs: 5, text: "새 줄", speaker: 1 }] : []),
          ],
        },
      ],
    });
  const a = followKey(lines("말"));
  expect(followKey(lines("말이 길어짐"))).not.toBe(a);
  expect(followKey(lines("말", true))).not.toBe(a);
  expect(followKey(lines("말"))).toBe(a);
  expect(atBottom({ scrollHeight: 1000, scrollTop: 790, clientHeight: 200 })).toBe(true);
  expect(atBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 200 })).toBe(false);
});

it("a refusal is decided when its headers come (the body stalls): 401/403/404 stop at once, 502 reconnects", async () => {
  const { meetingsApi } = await import("../src/api.js");
  const { statusCheck } = await import("../src/meeting/stream.js");
  for (const status of [401, 403, 404, 502]) {
    let cancelled = false;
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      asked.push(url);
      // The headers, then a body that never ends (until it is cancelled).
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"error":'));
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status, headers: { "content-type": "application/json" } });
    });
    const h = harness(statusCheck((signal) => meetingsApi.probe("m", signal)));
    h.f.start();
    h.sources[0]!.fire("error");
    await vi.waitFor(() => expect(h.phases.at(-1)).toBe(status === 502 ? "retrying" : "refused"));
    expect(asked).toEqual(["/api/meetings/m"]);
    expect(cancelled).toBe(true);
    // Decided before its deadline, which is cleared; no reconnection for a refusal for good.
    expect(h.deadlines[0]!.cleared).toBe(true);
    expect(h.timers.map((t) => t.ms)).toEqual(status === 502 ? [MEETING_RETRY_MS[0]] : []);
    expect(h.sources).toHaveLength(1);
    h.f.stop();
    vi.unstubAllGlobals();
  }
});
