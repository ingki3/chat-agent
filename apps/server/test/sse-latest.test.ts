import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyReply } from "fastify";
import { openSse } from "../src/sse.js";

/**
 * #286 stage 2 (Q7): `openSse`'s `onDrain` — a stream that only ever sends its latest state. A write refused marks it
 * `blocked` (no heartbeat piles up behind it) until its drain, which calls `onDrain`. Without it every caller's stream
 * writes exactly as before. The reply is a fake (no socket).
 */

afterEach(() => {
  vi.useRealTimers();
});

function fakeReply() {
  const res = Object.assign(new EventEmitter(), {
    chunks: [] as string[],
    ok: true,
    ended: false,
    writeHead() {},
    flushHeaders() {},
    write(chunk: string) {
      res.chunks.push(chunk);
      return res.ok;
    },
    end() {
      res.ended = true;
      res.emit("close");
    },
  });
  const reply = { hijack() {}, raw: res, server: { appBuild: undefined } } as unknown as FastifyReply;
  return { reply, res };
}

describe("openSse", () => {
  it("without `onDrain`: a refused write changes nothing — sends and heartbeats go on as before, never `blocked`", () => {
    vi.useFakeTimers();
    const { reply, res } = fakeReply();
    const s = openSse(reply, { heartbeatMs: 100 });
    res.ok = false;
    s.send("meeting", { a: 1 }, 3);
    expect(s.blocked).toBe(false);
    vi.advanceTimersByTime(250);
    s.send("meeting", { a: 2 }, 3);
    expect(res.chunks).toEqual([
      ": open\n\n",
      'id: 3\nevent: meeting\ndata: {"a":1}\n\n',
      ": hb\n\n",
      ": hb\n\n",
      'id: 3\nevent: meeting\ndata: {"a":2}\n\n',
    ]);
    s.close();
  });

  it("with `onDrain`: a refused write blocks it — no heartbeat meanwhile; its drain unblocks it and asks for the state once", () => {
    vi.useFakeTimers();
    const { reply, res } = fakeReply();
    const onDrain = vi.fn();
    const s = openSse(reply, { heartbeatMs: 100, onDrain });
    vi.advanceTimersByTime(100);
    expect(res.chunks.at(-1)).toBe(": hb\n\n");
    res.ok = false;
    s.send("meeting", { a: 1 }, 1);
    expect(s.blocked).toBe(true);
    const n = res.chunks.length;
    vi.advanceTimersByTime(1000);
    expect(res.chunks.length).toBe(n);
    expect(onDrain).not.toHaveBeenCalled();
    res.ok = true;
    res.emit("drain");
    expect(s.blocked).toBe(false);
    expect(onDrain).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(res.chunks.at(-1)).toBe(": hb\n\n");
    // A heartbeat refused blocks it too; closed meanwhile, its drain asks for nothing.
    res.ok = false;
    vi.advanceTimersByTime(100);
    expect(s.blocked).toBe(true);
    s.close();
    res.emit("drain");
    expect(onDrain).toHaveBeenCalledTimes(1);
  });

  it("PR #293 r10: its opening comment goes through the same write — refused, the stream starts blocked; the drain asks for its first state", () => {
    vi.useFakeTimers();
    const { reply, res } = fakeReply();
    res.ok = false;
    const onDrain = vi.fn();
    const s = openSse(reply, { heartbeatMs: 100, onDrain });
    expect(res.chunks).toEqual([": open\n\n"]);
    expect(s.blocked).toBe(true);
    vi.advanceTimersByTime(500);
    expect(res.chunks).toEqual([": open\n\n"]);
    res.ok = true;
    res.emit("drain");
    expect(s.blocked).toBe(false);
    expect(onDrain).toHaveBeenCalledTimes(1);
    s.close();
    // Without `onDrain` it is not blocked by it.
    const other = fakeReply();
    other.res.ok = false;
    expect(openSse(other.reply, { heartbeatMs: 100 }).blocked).toBe(false);
  });
});
