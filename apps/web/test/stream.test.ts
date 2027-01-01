import { createElement } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Run } from "@agentlee/shared";
import { FrameBatcher, useRunStream, type Scheduler } from "../src/chat/stream.js";
import { stage } from "./helpers/fake-page.js";

/** A scheduler driven by the test: `tick()` runs what is due, like the next animation frame. */
function manual() {
  let due: (() => void) | null = null;
  let scheduled = 0;
  const schedule: Scheduler = (fn) => {
    scheduled++;
    due = fn;
    return () => {
      if (due === fn) due = null;
    };
  };
  const tick = () => {
    const fn = due;
    due = null;
    fn?.();
  };
  return { schedule, tick, scheduled: () => scheduled };
}

describe("FrameBatcher", () => {
  it("hands over everything that arrived within a frame in one commit", () => {
    const clock = manual();
    const commits: number[][] = [];
    const b = new FrameBatcher<number>((evs) => commits.push(evs), clock.schedule);
    for (let i = 0; i < 1000; i++) b.push(i);
    expect(commits).toEqual([]); // nothing rendered per event
    expect(clock.scheduled()).toBe(1); // one frame asked for, not one per event
    clock.tick();
    expect(commits).toHaveLength(1);
    expect(commits[0]).toHaveLength(1000);
    b.push(1000);
    b.push(1001);
    clock.tick();
    expect(commits.map((c) => c.length)).toEqual([1000, 2]);
  });

  it("flush() hands over at once and cancels the pending frame; dispose() drops the rest", () => {
    const clock = manual();
    const commits: number[][] = [];
    const b = new FrameBatcher<number>((evs) => commits.push(evs), clock.schedule);
    b.push(1);
    b.flush();
    clock.tick();
    expect(commits).toEqual([[1]]);
    b.push(2);
    b.dispose();
    clock.tick();
    expect(commits).toEqual([[1]]);
  });
});

describe("useRunStream", () => {
  it("실시간 연결 기능이 아예 없으면 연결을 포기한 때와 같다: 예외 없이 lost, 다시 연결해도", async () => {
    expect(typeof EventSource).toBe("undefined");
    const run = { id: "R", assistantMessageId: "M", endedAt: null } as Run;
    const onEnd = vi.fn();
    const onLost = vi.fn();
    let now!: ReturnType<typeof useRunStream>;
    const Reply = () => ((now = useRunStream(run, onEnd, onLost)), null);
    const page = stage(() => createElement(Reply));
    onTestFinished(() => page.unmount());
    const lost = { runId: "R", messageId: "M", parts: [], notices: [], reconnecting: false, lost: true };
    for (const times of [1, 2]) {
      await page.caughtUp();
      await page.caughtUp();
      expect(now.live).toEqual(lost);
      expect([onLost.mock.calls.length, onEnd.mock.calls.length]).toEqual([times, 0]);
      now.reconnect();
    }
  });
});
