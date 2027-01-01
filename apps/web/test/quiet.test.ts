import { afterEach, describe, expect, it, vi } from "vitest";
import { Quiet, watchQuiet, type Hush } from "../src/chat/quiet.js";

const LOW = -60;
const LOUD = -30;
const n = (k: number, db: number | null) => Array.from({ length: k }, () => db);
/** What is told at each look, from the recording's first on. */
const told = (...levels: (number | null)[]) => {
  const q = new Quiet();
  return levels.map((db) => q.look(db));
};
const end = (all: Hush[]) => all.indexOf(0);
/** Spoken for a second. */
const SAID = [...n(5, LOW), ...n(10, LOUD)];

describe("when someone talking has stopped (#655)", () => {
  it("3 s of quiet after a sound: over; 2 and 1 are told from the first second on", () => {
    const got = told(...SAID, ...n(30, LOW)).slice(SAID.length);
    expect(got.slice(0, 9)).toEqual(n(9, null));
    expect([got.slice(9, 19), got.slice(19, 29), got[29]]).toEqual([n(10, 2), n(10, 1), 0]);
  });
  it("a sound meanwhile: counted afresh", () => {
    const got = told(...SAID, ...n(25, LOW), ...n(5, LOUD), ...n(30, LOW));
    expect([end(got), got[SAID.length + 26]]).toEqual([SAID.length + 25 + 5 + 29, null]);
  });
  it("talking on right at the end: its first loud look does not end it, whatever follows is heard", () => {
    const got = told(...SAID, ...n(29, LOW), ...n(50, LOUD), ...n(30, LOW));
    expect(got[SAID.length + 29]).toBe(1);
    expect(end(got)).toBe(SAID.length + 29 + 50 + 29);
  });
  it("one click right at the end: over one look later", () => {
    expect(end(told(...SAID, ...n(29, LOW), LOUD, ...n(5, LOW)))).toBe(SAID.length + 30);
  });
  it("clicks on and off never keep it going", () => {
    const clicks = Array.from({ length: 60 }, (_, i) => (i % 2 ? LOW : LOUD));
    expect(end(told(...SAID, ...clicks))).toBe(SAID.length + 31);
  });
  it("nothing heard: never over; told 10 s after the recording began, and no more once there is a sound", () => {
    const got = told(...n(600, LOW), ...n(3, LOUD));
    expect([end(got), got.indexOf("unheard"), got.at(-1)]).toEqual([-1, 99, null]);
  });
  it("nothing heard, the level not known at first: those 10 s are still the recording's", () => {
    const got = told(...n(20, null), ...n(100, LOW));
    expect([got.indexOf("blind"), got[20], got.indexOf("unheard")]).toEqual([9, null, 99]);
  });
  it("a microphone that begins with nothing at all: the room itself is no sound", () => {
    const got = told(...n(3, -120), ...n(300, -48));
    expect([end(got), got.includes("unheard")]).toEqual([-1, true]);
  });
  it("a noise that stays becomes the quiet of the room", () => {
    const got = told(...SAID, ...n(200, -45));
    expect(end(got)).toBeGreaterThan(SAID.length + 30);
  });
  it("the level not known: nothing is counted over it, told after a second — and no more once it is known", () => {
    const got = told(...SAID, ...n(20, LOW), ...n(50, null), ...n(30, LOW)).slice(SAID.length + 20);
    expect([got.indexOf("blind"), got[49], got[50], end(got)]).toEqual([9, "blind", null, 79]);
  });
  it("the level first known after 9.9 s: no sound heard is told at 10 s all the same", () => {
    const got = told(...n(99, null), ...n(5, LOW));
    expect([got[98], ...got.slice(99)]).toEqual(["blind", ...Array(5).fill("unheard")]);
  });
  it("told that nothing was heard: one look not known does not take it back", () => {
    expect(told(...n(105, LOW), null, LOW).slice(99)).toEqual(Array(8).fill("unheard"));
  });
  it("the level not known for 8 s: how quiet it was before is over with, a steady room is no sound", () => {
    const got = told(...n(4, LOW), ...n(80, null), ...n(109, -45));
    expect([got.some((h) => typeof h === "number"), got.at(-1)]).toEqual([false, "unheard"]);
  });
  it("the level not known for a while, then known: a sound is heard, and 3 s of quiet end it", () => {
    // Shorter than the 8 s: what was quiet before still tells the first word.
    expect(end(told(...n(5, LOW), ...n(20, null), ...n(10, LOUD), ...n(30, LOW)))).toBe(5 + 20 + 10 + 29);
    // Longer, with the words before it, or after it.
    expect(end(told(...SAID, ...n(100, null), ...n(30, LOW)))).toBe(SAID.length + 100 + 29);
    expect(end(told(...n(100, null), ...SAID, ...n(30, LOW)))).toBe(100 + SAID.length + 29);
  });
});

describe("watched (#655)", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const audio = (state: string, read: (buf: Float32Array) => void = () => {}) => {
    const close = vi.fn(async () => {});
    const node = { connect: (x: unknown) => x };
    vi.stubGlobal(
      "AudioContext",
      class {
        state = state;
        close = close;
        createMediaStreamSource = () => node;
      },
    );
    vi.stubGlobal("BiquadFilterNode", class { connect = node.connect; }); // prettier-ignore
    vi.stubGlobal("AnalyserNode", class { fftSize = 8; getFloatTimeDomainData = read; }); // prettier-ignore
    return close;
  };
  it("no audio graph in this browser: told at once, never over", () => {
    vi.stubGlobal("AudioContext", undefined);
    const tell = vi.fn();
    watchQuiet({} as MediaStream, tell)();
    expect(tell.mock.calls).toEqual([["blind"]]);
  });
  it.each([
    ["suspended", "blind", 1000],
    ["running", "unheard", 10_000],
  ])("%s all along: %s told after %i ms, never over; stopped: closed, no more told", (state, what, ms) => {
    vi.useFakeTimers();
    const close = audio(state);
    const tell = vi.fn();
    const stop = watchQuiet({} as MediaStream, tell);
    vi.advanceTimersByTime(ms - 1);
    expect(tell.mock.calls.every(([h]) => h === null)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(tell.mock.lastCall).toEqual([what]);
    vi.advanceTimersByTime(60_000);
    expect([tell.mock.lastCall, tell.mock.calls.some(([h]) => h === 0)]).toEqual([[what], false]);
    const before = tell.mock.calls.length;
    stop();
    vi.advanceTimersByTime(5000);
    expect([close.mock.calls.length, tell.mock.calls.length]).toEqual([1, before]);
  });
  it("reading it fails meanwhile: no count left standing, told after a second; read again: counted afresh", () => {
    vi.useFakeTimers();
    let level: number | null = 0;
    audio("running", (buf) => {
      if (level === null) throw new Error("synthetic");
      buf.fill(level);
    });
    const tell = vi.fn();
    const stop = watchQuiet({} as MediaStream, tell);
    const after = (ms: number, now: number | null) => {
      level = now;
      vi.advanceTimersByTime(ms);
      return tell.mock.lastCall![0] as Hush;
    };
    expect([after(500, 0), after(1000, 0.1), after(1500, 0)]).toEqual([null, null, 2]);
    expect([after(100, null), after(800, null), after(100, null)]).toEqual([null, null, "blind"]);
    expect([after(100, 0), after(2800, 0), after(100, 0)]).toEqual([null, 1, 0]);
    stop();
  });
});
