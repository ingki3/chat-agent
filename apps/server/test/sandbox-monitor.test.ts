import type { EventEmitter } from "node:events";
import os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `spawnIsolated`'s memory monitor (#294): only the process's own `exit` ends it — an `error` after it started (a
 * signal that could not be sent) does not. The child process and the clock are fakes (no sandbox-exec), so this runs
 * on any platform; the same with a real process is in isolation.test.ts (macOS).
 */
const h = vi.hoisted(() => ({ pid: 424_242 as number | undefined, children: [] as unknown[] }));

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  const { EventEmitter: Emitter } = await import("node:events");
  const { PassThrough: Pipe } = await import("node:stream");
  return {
    ...real,
    spawn: () => {
      const child = Object.assign(new Emitter(), {
        pid: h.pid,
        stdin: new Pipe(),
        stdout: new Pipe(),
        stderr: new Pipe(),
        kill: vi.fn(() => true),
      });
      h.children.push(child);
      return child;
    },
  };
});

type FakeChild = EventEmitter & { pid: number | undefined; kill: ReturnType<typeof vi.fn> };

// The setup file already loaded the sandbox module with the real child_process: load it anew.
vi.resetModules();
const { spawnIsolated } = await import("../src/isolation/sandbox.js");

const PID = 424_242;
const LIMIT = 1024 * 1024;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let kills: unknown[][] = [];
/** What the injected measurement answers (KB, as `ps` does), and how often it was asked. */
let rss = 1;
let samples = 0;

beforeEach(() => {
  h.pid = PID;
  h.children.length = 0;
  kills = [];
  rss = 1;
  samples = 0;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  vi.spyOn(process, "kill").mockImplementation((...args: unknown[]) => (kills.push(args), true));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(process, "platform", platform);
});

const start = () => {
  const child = spawnIsolated({
    command: process.execPath,
    args: [],
    cwd: os.tmpdir(),
    env: {},
    read: [],
    write: [],
    maxRssBytes: LIMIT,
    probe: () => {
      samples++;
      return Promise.resolve([{ pid: PID, rss }]);
    },
  });
  return { child, fake: h.children.at(-1) as FakeChild };
};

describe("spawnIsolated's memory monitor (fake clock, #294)", () => {
  it("an error after the process started leaves it on: over the limit later, the group is killed once", async () => {
    const { child, fake } = start();
    await vi.advanceTimersByTimeAsync(500);
    expect(samples).toBe(2);
    fake.emit("error", new Error("kill EPERM"));
    await vi.advanceTimersByTimeAsync(500);
    expect(samples).toBe(4);
    expect(kills).toEqual([]);

    rss = LIMIT / 1024 + 1;
    await vi.advanceTimersByTimeAsync(250);
    expect(child.isolationKill).toBe("memory");
    expect(kills).toEqual([[-PID, "SIGKILL"]]);
    // Still over it until the exit is seen: no second signal.
    await vi.advanceTimersByTimeAsync(1000);
    expect(kills).toHaveLength(1);

    fake.emit("exit", null, "SIGKILL");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the monitor's own signal failing (an error from inside it) neither repeats it nor leaves a timer after the exit", async () => {
    const { child, fake } = start();
    vi.mocked(process.kill).mockImplementation(() => {
      throw new Error("kill EPERM");
    });
    fake.kill.mockImplementation(() => {
      fake.emit("error", new Error("kill EPERM"));
      return false;
    });
    rss = LIMIT / 1024 + 1;
    await vi.advanceTimersByTimeAsync(1000);
    expect(child.isolationKill).toBe("memory");
    expect(fake.kill).toHaveBeenCalledTimes(1);
    fake.emit("exit", 0, null);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a process that never started leaves no timer", async () => {
    h.pid = undefined;
    const { child, fake } = start();
    fake.emit("error", new Error("spawn ENOENT"));
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(samples).toBe(0);
    expect(kills).toEqual([]);
    expect(child.isolationKill).toBeUndefined();
  });

  it("a normal exit leaves no timer; a measurement still under way then sends no signal", async () => {
    const { child, fake } = start();
    expect(vi.getTimerCount()).toBe(1);
    rss = LIMIT / 1024 + 1;
    // The clock moves synchronously: the measurement is asked for, its answer not yet read when the exit comes.
    vi.advanceTimersByTime(250);
    expect(samples).toBe(1);
    fake.emit("exit", 0, null);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(samples).toBe(1);
    expect(kills).toEqual([]);
    expect(child.isolationKill).toBeUndefined();
  });
});
