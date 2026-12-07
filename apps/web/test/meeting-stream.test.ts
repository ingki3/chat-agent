import { afterEach, expect, it, vi } from "vitest";
import { MEETING_ERRORS, meetingLines, type MeetingStreamEvent } from "@agentlee/shared";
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
  const states: { phase: string; error?: unknown }[] = [];
  let checks = 0;
  // #286 stage 2: the provisional lines as the panel keeps them — from each event, gone with every drop.
  let provisional: readonly string[] | null = null;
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
    onData: (ev) => {
      data.push(ev);
      provisional = ev.provisional?.lines.length ? ev.provisional.lines : null;
    },
    onDrop: () => (provisional = null),
    onState: (s) => {
      phases.push(s.phase);
      states.push(s);
    },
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
    states,
    checks: () => checks,
    provisional: () => provisional,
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

it("an answered look keeps its deadline only to end its signal", async () => {
  const h = harness(async () => ({ ok: true }));
  h.f.start();
  h.sources[0]!.fire("error");
  await h.tick();
  // Answered: the reconnection is set; the deadline stays only to end the look's signal — firing it changes nothing else.
  expect([h.deadlines[0]!.cleared, h.signals[0]!.aborted, h.timers.length]).toEqual([false, false, 1]);
  const phases = h.phases.length;
  h.deadlines[0]!.fn();
  await h.tick();
  expect([h.signals[0]!.aborted, h.timers.length, h.sources.length, h.phases.length]).toEqual([
    true,
    1,
    1,
    phases,
  ]);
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

/** A fetch answering `status` with a JSON body — whole, or one that never ends (`stall`), or no answer at all. */
function answer(status: number | "none", body: unknown = {}, o: { stall?: boolean; json?: boolean } = {}) {
  const asked: string[] = [];
  const fetch = (url: string, init?: RequestInit) => {
    asked.push(url);
    if (status === "none")
      return new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
      );
    const text = JSON.stringify(body);
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(o.stall ? text.slice(0, 3) : text));
        if (!o.stall) c.close();
        else
          init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
      },
    });
    return Promise.resolve(
      new Response(stream, {
        status,
        headers: { "content-type": o.json === false ? "text/html" : "application/json" },
      }),
    );
  };
  return { fetch, asked };
}

it("the look is the standard read: its refusal stops (and says why), anything else reconnects (replan after r3)", async () => {
  const api = await import("../src/api.js");
  const { viewCheck } = await import("../src/meeting/stream.js");
  const look = (h: ReturnType<typeof harness>) => {
    h.f.start();
    h.sources[0]!.fire("error");
  };
  const followWith = () => harness(viewCheck((signal) => api.meetingsApi.view("m", signal)));

  // JSON 401: the app's login re-check, once; no reconnection.
  const relogin = vi.fn();
  api.setUnauthenticatedHandler(relogin);
  let a = answer(401, { error: "unauthenticated" });
  vi.stubGlobal("fetch", a.fetch);
  let h = followWith();
  look(h);
  await vi.waitFor(() => expect(h.phases.at(-1)).toBe("refused"));
  expect([relogin.mock.calls.length, h.sources.length, h.timers.length, a.asked]).toEqual([
    1,
    1,
    0,
    ["/api/meetings/m"],
  ]);
  h.f.stop();

  // 403 meeting_disabled: the meeting's own words; no reconnection.
  a = answer(403, { error: "meeting_disabled" });
  vi.stubGlobal("fetch", a.fetch);
  h = followWith();
  look(h);
  await vi.waitFor(() => expect(h.phases.at(-1)).toBe("refused"));
  const refusedWith = (h2: ReturnType<typeof harness>) => h2.states.at(-1)!.error;
  expect(api.errorText(refusedWith(h))).toBe(MEETING_ERRORS.meeting_disabled);
  expect([h.sources.length, h.timers.length]).toEqual([1, 0]);
  h.f.stop();

  // 404: stopped.
  vi.stubGlobal("fetch", answer(404, { error: "not_found" }).fetch);
  h = followWith();
  look(h);
  await vi.waitFor(() => expect(h.phases.at(-1)).toBe("refused"));
  expect([h.sources.length, h.timers.length]).toEqual([1, 0]);
  h.f.stop();

  // 502: a passing failure — reconnects after 1 s.
  vi.stubGlobal("fetch", answer(502, { error: "bad_gateway" }).fetch);
  h = followWith();
  look(h);
  await vi.waitFor(() => expect(h.timers.map((t) => t.ms)).toEqual([MEETING_RETRY_MS[0]]));
  expect(h.phases.at(-1)).toBe("retrying");
  h.f.stop();

  // No answer: given up at the 10 s deadline (the request aborted), then reconnects.
  vi.stubGlobal("fetch", answer("none").fetch);
  h = followWith();
  look(h);
  await h.tick();
  expect([h.timers.length, h.deadlines.map((d) => d.ms)]).toEqual([0, [MEETING_CHECK_MS]]);
  h.deadlines[0]!.fn();
  await vi.waitFor(() => expect(h.timers.map((t) => t.ms)).toEqual([MEETING_RETRY_MS[0]]));
  expect(h.signals[0]!.aborted).toBe(true);
  h.f.stop();

  // Locked (replan 3): our JSON refusal whose body never ends is the deadline — a passing failure, reconnected with
  // the growing wait up to 30 s.
  vi.stubGlobal("fetch", answer(403, { error: "meeting_disabled" }, { stall: true }).fetch);
  h = followWith();
  h.f.start();
  for (let i = 0; i < 5; i++) {
    h.sources.at(-1)!.fire("error");
    await h.tick();
    h.deadlines.at(-1)!.fn();
    await vi.waitFor(() => expect(h.timers).toHaveLength(i + 1));
    h.timers.at(-1)!.fn();
  }
  expect(h.timers.map((t) => t.ms)).toEqual([1000, 3000, 9000, 30_000, 30_000]);
  expect(h.phases).not.toContain("refused");
  h.f.stop();

  // The outer login's code (JSON 403 access_denied): the page reloads once so it can be renewed.
  const reload = vi.fn();
  vi.stubGlobal("window", { location: { reload } });
  vi.stubGlobal("fetch", answer(403, { error: "access_denied" }).fetch);
  h = followWith();
  look(h);
  await vi.waitFor(() => expect(h.phases.at(-1)).toBe("refused"));
  expect(reload).toHaveBeenCalledTimes(1);
  h.f.stop();
  api.setUnauthenticatedHandler(() => {});
});

it("a look's outer-login check acts only while that look is still wanted (left, or a newer connection: no reload)", async () => {
  for (const when of ["left", "reconnected", "still wanted"] as const) {
    vi.resetModules();
    const api = await import("../src/api.js");
    const { viewCheck } = await import("../src/meeting/stream.js");
    const reload = vi.fn();
    vi.stubGlobal("window", { location: { reload } });
    // The meeting read fails (the network); the outer-login check it starts is held, and answers 401 when let go —
    // whatever its signal says (the page must not act on it late).
    const held: ((r: Response) => void)[] = [];
    vi.stubGlobal("fetch", (url: string) =>
      url === "/api/health"
        ? new Promise<Response>((r) => held.push(r))
        : Promise.reject(new TypeError("Failed to fetch")),
    );
    const h = harness(viewCheck((signal) => api.meetingsApi.view("m", signal)));
    h.f.start();
    h.sources[0]!.fire("error");
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await vi.waitFor(() => expect(h.timers.map((t) => t.ms)).toEqual([MEETING_RETRY_MS[0]]));
    if (when === "left") h.f.stop();
    if (when === "reconnected") {
      h.timers[0]!.fn();
      h.sources[1]!.fire("meeting", event(2, "다시 연결"));
      expect(h.phases.at(-1)).toBe("live");
    }
    held[0]!(new Response("", { status: 401 }));
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect([when, reload.mock.calls.length]).toEqual([when, when === "still wanted" ? 1 : 0]);
    h.f.stop();
    vi.unstubAllGlobals();
  }
});

it("a late outer-login check of a look past its deadline never reloads, on a virtual clock (review r5)", async () => {
  for (const at of [11_000, 5_000]) {
    vi.resetModules();
    vi.useFakeTimers();
    try {
      const api = await import("../src/api.js");
      const { MeetingFollow, viewCheck } = await import("../src/meeting/stream.js");
      const reload = vi.fn();
      vi.stubGlobal("window", { location: { reload } });
      // Every meeting read fails (the network); each starts an outer-login check, held until let go.
      const held: ((r: Response) => void)[] = [];
      vi.stubGlobal("fetch", (url: string) =>
        url === "/api/health"
          ? new Promise<Response>((r) => held.push(r))
          : Promise.reject(new TypeError("Failed to fetch")),
      );
      const sources: { onerror: ((e: Event) => void) | null }[] = [];
      const f = new MeetingFollow("m", {
        open: () => {
          const es = { onerror: null, addEventListener() {}, close() {} };
          sources.push(es);
          return es;
        },
        check: viewCheck((signal) => api.meetingsApi.view("m", signal)),
        onData: () => {},
        onState: () => {},
      });
      f.start();
      // Fails, then 1 → 3 → 9 s; the fourth look fails too and only the 30 s reconnection is left.
      for (const wait of [1000, 3000, 9000]) {
        sources.at(-1)!.onerror?.(new Event("error"));
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(wait);
      }
      expect(sources).toHaveLength(4);
      sources.at(-1)!.onerror?.(new Event("error"));
      await vi.advanceTimersByTimeAsync(0);
      expect(held).toHaveLength(4);
      // Its outer-login check answers 401 at `at` ms: after the 10 s deadline nothing; within it, the page reloads.
      await vi.advanceTimersByTimeAsync(at);
      held[3]!(new Response("", { status: 401 }));
      await vi.advanceTimersByTimeAsync(0);
      expect([at, reload.mock.calls.length]).toEqual([at, at > 10_000 ? 0 : 1]);
      // Exactly one reconnection, at 30 s.
      await vi.advanceTimersByTimeAsync(30_000 - at - 1);
      expect(sources).toHaveLength(4);
      await vi.advanceTimersByTimeAsync(1);
      expect(sources).toHaveLength(5);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sources).toHaveLength(5);
      f.stop();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  }
});

it("#286 stage 2: the provisional lines go with the connection — a reconnection, `end`, `evicted`, a refusal, the page going; a late event never brings them back", async () => {
  const withLines = (version: number, lines: string[]): MeetingStreamEvent => ({
    ...event(version, "확정"),
    provisional: { lines },
  });
  // A failure (then the reconnection's first event without any).
  let h = harness();
  h.f.start();
  h.sources[0]!.fire("meeting", withLines(1, ["잠정 하나"]));
  expect(h.provisional()).toEqual(["잠정 하나"]);
  h.sources[0]!.fire("meeting", { ...event(1, "확정"), provisional: null });
  expect(h.provisional()).toBeNull();
  h.sources[0]!.fire("meeting", withLines(1, ["잠정 둘"]));
  h.sources[0]!.fire("error");
  expect(h.provisional()).toBeNull();
  h.sources[0]!.fire("meeting", withLines(1, ["늦은 잠정"]));
  expect(h.provisional()).toBeNull();
  await h.tick();
  h.timers[0]!.fn();
  h.sources[1]!.fire("meeting", event(2, "확정"));
  expect(h.provisional()).toBeNull();
  // `end`, `evicted`, the page going.
  for (const end of ["end", "evicted", "stop"] as const) {
    h = harness();
    h.f.start();
    h.sources[0]!.fire("meeting", withLines(1, ["잠정"]));
    expect(h.provisional()).toEqual(["잠정"]);
    if (end === "stop") h.f.stop();
    else h.sources[0]!.fire(end);
    expect(h.provisional(), end).toBeNull();
    h.sources[0]!.fire("meeting", withLines(1, ["늦은 잠정"]));
    expect(h.provisional(), end).toBeNull();
  }
  // A refusal for good (the look after a failure answers 403).
  h = harness(async () => ({ ok: false, status: 403, error: new Error("refused") }));
  h.f.start();
  h.sources[0]!.fire("meeting", withLines(1, ["잠정"]));
  h.sources[0]!.fire("error");
  await h.tick();
  expect(h.phases.at(-1)).toBe("refused");
  expect(h.provisional()).toBeNull();
});
