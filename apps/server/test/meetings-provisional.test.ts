import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { AUDIO_DIR } from "../src/audio/packages.js";
import { workFolders } from "../src/audio/runner.js";
import { buildProfile } from "../src/isolation/sandbox.js";
import {
  LIVE_ENTRY,
  lineReader,
  liveWorkerOptions,
  sandboxedLiveWorker,
  type LiveChild,
} from "../src/meetings/live-worker.js";
import {
  GUARD_END_MS,
  LIVE,
  LiveGate,
  LiveTail,
  keptSegments,
  linesAfterAnswer,
  linesAfterCommit,
  overlaps,
  placeAt,
  speechIn,
  subtract,
  windowStart,
  type LiveLine,
  type Span,
} from "../src/meetings/provisional.js";
import { FAKE_ENV } from "./helpers/meeting-app.js";

/**
 * #286 provisional lines — the pure parts: the hallucination guard on synthetic sound (P3, review Q9), the tail's
 * piece-relative timeline, its order checks and its replacement by confirmed commits (Q1, Q4), the receiving budgets
 * (Q3), and the resident worker's protocol against a fake child process (Q5 — never Python, never a model).
 */

const RATE = 16_000;
const ms = (n: number) => Math.round((n * RATE) / 1000);

/** A deterministic random source (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Gaussian noise at `db` dBFS (RMS). */
function noise(lenMs: number, db: number, seed = 1): Float64Array {
  const r = rng(seed);
  const sigma = 32768 * 10 ** (db / 20);
  const out = new Float64Array(ms(lenMs));
  for (let i = 0; i < out.length; i += 2) {
    const u = Math.max(1e-12, r());
    const v = r();
    const m = Math.sqrt(-2 * Math.log(u));
    out[i] = sigma * m * Math.cos(2 * Math.PI * v);
    if (i + 1 < out.length) out[i + 1] = sigma * m * Math.sin(2 * Math.PI * v);
  }
  return out;
}

/**
 * Speech-like sound: syllables of `syllableMs` (a 150 Hz voice with three harmonics under a Hann envelope, its loudest
 * stretch at `db` dBFS RMS) every `periodMs`.
 */
function syllables(
  lenMs: number,
  db: number,
  o: { syllableMs?: number; periodMs?: number } = {},
): Float64Array {
  const syl = ms(o.syllableMs ?? 180);
  const period = ms(o.periodMs ?? 300);
  // The harmonic sum's RMS is that of its parts: 1 + 0.25 + 0.0625 + 0.015 (of amplitude² / 2).
  const amp = (32768 * 10 ** (db / 20)) / Math.sqrt((1 + 0.25 + 0.0625 + 0.015625) / 2);
  const out = new Float64Array(ms(lenMs));
  for (let i = 0; i < out.length; i++) {
    const k = i % period;
    if (k >= syl) continue;
    const env = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / syl);
    const t = i / RATE;
    const v =
      Math.sin(2 * Math.PI * 150 * t) +
      0.5 * Math.sin(2 * Math.PI * 300 * t) +
      0.25 * Math.sin(2 * Math.PI * 450 * t) +
      0.125 * Math.sin(2 * Math.PI * 600 * t);
    out[i] = amp * env * v;
  }
  return out;
}

const silence = (lenMs: number) => new Float64Array(ms(lenMs));
function mix(...parts: Float64Array[]): Float64Array {
  const n = Math.max(...parts.map((p) => p.length));
  const out = new Float64Array(n);
  for (const p of parts) for (let i = 0; i < p.length; i++) out[i]! += p[i]!;
  return out;
}
function cat(...parts: Float64Array[]): Float64Array {
  const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
function s16(x: Float64Array): Buffer {
  const b = Buffer.alloc(x.length * 2);
  for (let i = 0; i < x.length; i++)
    b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i]!))), i * 2);
  return b;
}
/** A piece's place in the tab's stream when every piece is exactly 30 s (the tests' own convention). */
const streamAt = (seq: number, sample: number) => (seq - 1) * 30 * RATE + sample;
/** A tail of these sounds fed as 1-second frames of piece `seq` from `sample` on (`at`: its place in the stream). */
function feed(tail: LiveTail, pcm: Buffer, seq = 1, sample = 0, now = 0, at = streamAt(seq, sample)) {
  const frame = RATE * 2;
  for (let b = 0; b < pcm.length; b += frame) {
    const r = tail.frame(
      seq,
      sample + b / 2,
      at + b / 2,
      pcm.subarray(b, Math.min(pcm.length, b + frame)),
      now,
    );
    expect(r.ok).toBe(true);
  }
}

describe("the hallucination guard (P3, Q9)", () => {
  it("digital silence and steady noise at −55, −45 and −35 dBFS: no call, no new line", () => {
    for (const s of [silence(5000), noise(5000, -55), noise(5000, -45, 2), noise(5000, -35, 3)]) {
      expect(speechIn(s16(s)).voicedMs).toBeLessThan(300);
      const tail = new LiveTail();
      feed(tail, s16(s));
      expect(tail.plan()).toBeUndefined();
      expect(tail.lines).toEqual([]);
    }
    // 1–5 s tails alike (① §5: every such tail came back as "감사합니다").
    for (const len of [1000, 2000, 3000, 5000])
      for (const db of [-55, -45, -35]) {
        const tail = new LiveTail();
        feed(tail, s16(noise(len, db, len + db)));
        expect(tail.plan()).toBeUndefined();
      }
  });

  it("PR #293 r1: steady noise starting after silence (digital or a quiet room), or stopping into it: no call", () => {
    for (const db of [-55, -45, -35]) {
      const cases = [
        cat(silence(1000), noise(2000, db, 7)),
        cat(noise(1000, -70, 8), noise(3000, db, 9)),
        cat(noise(2000, db, 10), silence(1000)),
        cat(silence(1000), noise(2000, db, 11), silence(1000), noise(2000, db, 12)),
      ];
      for (const c of cases) {
        expect(speechIn(s16(c)).voicedMs).toBe(0);
        const tail = new LiveTail();
        feed(tail, s16(c));
        expect(tail.plan()).toBeUndefined();
      }
    }
  });

  it("PR #293 r2: (silence | a quiet room) × noise of 0.3, 0.5, 1, 2, 5 s × −55/−45/−35 dBFS, between them: no call", () => {
    for (const ground of ["silence", "room"] as const)
      for (const len of [300, 500, 1000, 2000, 5000])
        for (const db of [-55, -45, -35]) {
          const bed = (ms2: number, seed: number) =>
            ground === "silence" ? silence(ms2) : noise(ms2, -70, seed);
          const c = cat(bed(1000, len + 1), noise(len, db, len + db), bed(1000, len + 2));
          expect(speechIn(s16(c)).voicedMs, `${ground} ${len} ms ${db} dBFS`).toBe(0);
          const tail = new LiveTail();
          feed(tail, s16(c));
          expect(tail.plan(), `${ground} ${len} ms ${db} dBFS`).toBeUndefined();
        }
  });

  it("quiet speech is kept: syllables at −45 dBFS over a quiet room, and speech over −35 dBFS noise", () => {
    const quiet = mix(syllables(3000, -45), noise(3000, -70, 4));
    expect(speechIn(s16(quiet)).voicedMs).toBeGreaterThanOrEqual(300);
    const tail = new LiveTail();
    feed(tail, s16(quiet));
    const plan = tail.plan()!;
    expect(plan).toBeDefined();
    expect(plan.inputMs).toBeGreaterThan(2500);
    const loudOverNoise = mix(syllables(3000, -20), noise(3000, -35, 5));
    expect(speechIn(s16(loudOverNoise)).voicedMs).toBeGreaterThanOrEqual(300);
    // Quiet speech right after silence that ends a stretch of steady noise: still speech.
    const after = cat(noise(1500, -35, 6), silence(500), mix(syllables(2000, -40), noise(2000, -70, 13)));
    expect(speechIn(s16(after)).voicedMs).toBeGreaterThanOrEqual(300);
    // Too little speech (one short syllable in 3 s): no call.
    const one = cat(syllables(150, -30, { syllableMs: 150, periodMs: 150 }), silence(2850));
    expect(speechIn(s16(one)).voicedMs).toBeLessThan(300);
  });

  it("the silence after the last speech is cut to 0.5 s; a short last syllable stays in", () => {
    const sp = cat(syllables(2000, -30), silence(3000));
    const r = speechIn(s16(sp));
    expect(r.keep / RATE).toBeGreaterThan(2.3);
    expect(r.keep / RATE).toBeLessThanOrEqual(2.0 + 0.5 + 0.02);
    // Speech, a second of silence, one short syllable, a little silence: the syllable is inside the input.
    const tailEnd = cat(
      syllables(2000, -30),
      silence(1000),
      syllables(150, -38, { syllableMs: 150, periodMs: 150 }),
      silence(200),
    );
    const k = speechIn(s16(tailEnd));
    expect(k.lastVoiced / RATE).toBeGreaterThan(3.0);
    expect(k.keep).toBe(Math.min(ms(3350), k.lastVoiced + ms(500)));
  });

  it("a segment starting within 0.3 s of the cut input's end is dropped; times stay inside the input", () => {
    const kept = keptSegments(
      [
        { start: 0, end: 1.2, text: " 안녕하세요 " },
        { start: 1.2, end: 9, text: "넘치는 끝" },
        { start: 2.75, end: 3, text: "감사합니다." },
        { start: 3.2, end: 3.5, text: "없는 말" },
        { start: 0.5, end: 0.4, text: "거꾸로" },
        { start: 1, end: 2, text: "   " },
      ],
      3000,
    );
    expect(kept).toEqual([
      { start: 0, end: 1.2, text: "안녕하세요" },
      { start: 1.2, end: 3, text: "넘치는 끝" },
    ]);
    expect(GUARD_END_MS).toBe(300);
  });

  it("speech followed by silence: one call, not again for the same speech (no repeated call)", () => {
    const tail = new LiveTail();
    feed(tail, s16(cat(syllables(3000, -30), silence(300))));
    const p1 = tail.plan()!;
    expect(tail.apply(p1, [{ start: 0, end: 2.5, text: "말" }])).toBe(true);
    // Silence keeps coming: no new speech — nothing.
    for (let k = 0; k < 5; k++) {
      feed(tail, s16(silence(1000)), 1, Math.round(3.3 * RATE) + k * RATE);
      expect(tail.plan()).toBeUndefined();
    }
    // New speech: a call again.
    feed(tail, s16(syllables(1500, -30)), 1, Math.round(8.3 * RATE));
    expect(tail.plan()).toBeDefined();
  });

  it("PR #293 r1: a short last word after a pause is sent once (new sound ≥ 1 s and new speech), not again", () => {
    const tail = new LiveTail();
    feed(tail, s16(cat(syllables(2000, -30), silence(300))));
    const p1 = tail.plan()!;
    tail.apply(p1, [{ start: 0, end: 1.8, text: "문장" }]);
    // A 0.3 s word, then silence: after a second of new sound, one call.
    feed(tail, s16(cat(syllables(300, -32, { syllableMs: 180, periodMs: 300 }), silence(700))), 1, ms(2300));
    const p2 = tail.plan()!;
    expect(p2).toBeDefined();
    expect(p2.inputMs).toBeGreaterThan(2400);
    tail.apply(p2, [
      { start: 0, end: 1.8, text: "문장" },
      { start: 2.3, end: 2.6, text: "네" },
    ]);
    // More silence: nothing more.
    feed(tail, s16(silence(2000)), 1, ms(3300));
    expect(tail.plan()).toBeUndefined();
  });
});

describe("the timeline's rules (PR #293 r2: one coordinate, the stream)", () => {
  it("subtract / overlaps: a table, and random spans (what is left never overlaps what was cut, and fills the rest)", () => {
    const table: [Span, Span[], Span[]][] = [
      [{ from: 0, to: 10 }, [], [{ from: 0, to: 10 }]],
      [{ from: 0, to: 10 }, [{ from: 10, to: 20 }], [{ from: 0, to: 10 }]],
      [{ from: 0, to: 10 }, [{ from: 0, to: 10 }], []],
      [
        { from: 0, to: 10 },
        [{ from: 3, to: 5 }],
        [
          { from: 0, to: 3 },
          { from: 5, to: 10 },
        ],
      ],
      [
        { from: 0, to: 10 },
        [
          { from: -5, to: 4 },
          { from: 8, to: 30 },
        ],
        [{ from: 4, to: 8 }],
      ],
      [{ from: 5, to: 5 }, [], []],
    ];
    for (const [s, cut, want] of table) expect(subtract(s, cut)).toEqual(want);
    const r = rng(42);
    for (let k = 0; k < 500; k++) {
      const span = () => {
        const a = Math.floor(r() * 100);
        return { from: a, to: a + Math.floor(r() * 40) };
      };
      const s = span();
      const cut = Array.from({ length: Math.floor(r() * 4) }, span);
      const left = subtract(s, cut);
      for (const p of left) {
        expect(p.to).toBeGreaterThan(p.from);
        expect(p.from).toBeGreaterThanOrEqual(s.from);
        expect(p.to).toBeLessThanOrEqual(s.to);
        for (const c of cut) expect(overlaps(p, c)).toBe(false);
      }
      // Every sample of `s` is either left or cut.
      for (let i = s.from; i < s.to; i++) {
        const inLeft = left.some((p) => i >= p.from && i < p.to);
        const inCut = cut.some((c) => i >= c.from && i < c.to);
        expect(inLeft !== inCut).toBe(true);
      }
    }
  });

  it("lines after a commit: every line sharing a sample goes; one running past it asks for a remake", () => {
    const L = (from: number, to: number, text = "x") => ({ from, to, text });
    const table: [LiveLine[], Span[], string[], boolean][] = [
      [[L(0, 10, "a"), L(10, 20, "b")], [{ from: 0, to: 10 }], ["b"], false],
      [[L(0, 10, "a"), L(10, 20, "b")], [{ from: 0, to: 12 }], [], true],
      // A line across the end of a missing piece into the next one's committed start (r2 repro): it goes.
      [[L(29, 31, "across")], [{ from: 30, to: 32 }], [], true],
      [[L(5, 8, "inside")], [{ from: 0, to: 10 }], [], false],
      [[L(12, 15, "after")], [{ from: 0, to: 10 }], ["after"], false],
    ];
    for (const [lines, cut, kept, remake] of table) {
      const r = linesAfterCommit(lines, cut);
      expect(r.lines.map((l) => l.text)).toEqual(kept);
      expect(r.remake).toBe(remake);
    }
  });

  it("the window's start: the newest 28 s, moved to the next line edge; lines not ending before it are replaced", () => {
    const S = RATE;
    const L = (from: number, to: number, text = "x") => ({ from: from * S, to: to * S, text });
    // Short run: from its start.
    expect(windowStart(0, 20 * S, [L(0, 19)])).toBe(0);
    // The r2 repro: a line [0, 25.5) and a run up to 28.25 s — the natural start (0.25 s) is inside it: the window
    // starts at its end, and the line stays whole.
    const lines = [L(0, 25.5, "old")];
    const from = windowStart(0, 28.25 * S, lines);
    expect(from).toBe(25.5 * S);
    expect(linesAfterAnswer(lines, from, [L(25.6, 27, "new")]).map((l) => l.text)).toEqual(["old", "new"]);
    // When the edge would leave less than 2 s, the natural start; the line it falls in is replaced (no duplicate).
    const long = [L(0, 27.5, "old")];
    const from2 = windowStart(0, 29 * S, long);
    expect(from2).toBe(1 * S);
    expect(linesAfterAnswer(long, from2, [L(1, 28, "new")]).map((l) => l.text)).toEqual(["new"]);
    // Lines ending before the window stay; any overlapping it (even by a sample) is the window's.
    expect(
      linesAfterAnswer([L(0, 5, "a"), L(5, 9, "b"), L(8, 12, "c")], 9 * S, []).map((l) => l.text),
    ).toEqual(["a", "b"]);
  });

  it("placing a stream place on the meeting: by a decoded piece where known, else from the first piece; a hole never pulls later lines earlier", () => {
    const S = RATE;
    // Piece 1 starts at stream 0, piece 2 at stream 30 s (1's last 6 s were lost: the stream still knows).
    const starts = new Map([
      [1, 0],
      [2, 30 * S],
    ]);
    expect(placeAt(31 * S, starts, new Map(), 30_000)).toBe(31_000);
    // Piece 1 decoded at 0 (its WebM 29.9 s): still from the stream — piece 2 not decoded yet.
    expect(placeAt(31 * S, starts, new Map([[1, 0]]), 30_000)).toBe(31_000);
    // Piece 2 decoded at 29.9 s: placed from it.
    expect(
      placeAt(
        31 * S,
        starts,
        new Map([
          [1, 0],
          [2, 29_900],
        ]),
        30_000,
      ),
    ).toBe(30_900);
    // A place in piece 1 is placed from piece 1, whatever piece 2 says.
    expect(
      placeAt(
        10 * S,
        starts,
        new Map([
          [1, 0],
          [2, 29_900],
        ]),
        30_000,
      ),
    ).toBe(10_000);
    // The first piece seen is the 3rd (the tap started late): it begins at 60 s.
    expect(placeAt(5 * S, new Map([[3, 2 * S]]), new Map(), 30_000)).toBe(63_000);
  });
});

describe("the tail (Q1, Q3, Q4)", () => {
  const speech = (lenMs: number) => s16(syllables(lenMs, -30));

  it("order: a repeat is taken as nothing, an overlap refused, a hole in the stream is a gap", () => {
    const tail = new LiveTail();
    const one = speech(1000);
    expect(tail.frame(1, 0, 0, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    expect(tail.frame(1, 0, 0, one, 0)).toEqual({ ok: true, kept: 0, gap: false });
    expect(tail.frame(1, RATE / 2, RATE / 2, one, 0)).toEqual({ ok: false, code: "meeting_live_order" });
    expect(tail.frame(1, RATE, RATE, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    // The recorder's next piece, its first sample right after the last one in the stream.
    expect(tail.frame(2, 0, 2 * RATE, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    expect(tail.bytes()).toBe(3 * RATE * 2);
    expect(tail.frame(1, 5 * RATE, 5 * RATE, one, 0)).toEqual({ ok: true, kept: 0, gap: false });
    const g = tail.gen;
    expect(tail.frame(2, 3 * RATE, 5 * RATE, one, 0)).toEqual({ ok: true, kept: RATE, gap: true });
    expect(tail.gen).toBe(g + 1);
    expect(tail.bytes()).toBe(RATE * 2);
    // The next piece's start noted late but the stream continuing — and nothing said uncertain: no gap.
    expect(tail.frame(3, 100, 6 * RATE, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    expect(tail.starts.get(3)).toBe(6 * RATE - 100);
  });

  it("PR #293 r2: a late boundary the tab says is uncertain (`reset`): the run starts again, a planned call and the lines from that piece's start go", () => {
    const tail = new LiveTail();
    feed(tail, speech(3000), 1);
    const plan = tail.plan()!;
    tail.apply(plan, [{ start: 0.1, end: 2.5, text: "앞" }]);
    const p2 = (() => {
      feed(tail, speech(1500), 1, 3 * RATE);
      return tail.plan();
    })();
    // Piece 2 started at 4.0 s in the stream, noted after 4.5 s was sent under piece 1: the next frame is marked.
    const r = tail.frame(2, 0.5 * RATE, 4.5 * RATE, speech(1000), 0, true);
    expect(r).toEqual({ ok: true, kept: RATE, gap: true });
    expect(tail.starts.get(2)).toBe(4 * RATE);
    expect(tail.bytes()).toBe(RATE * 2);
    if (p2) expect(tail.apply(p2, [{ start: 0, end: 1, text: "늦음" }])).toBe(false);
    // "앞" ended before piece 2's start: kept.
    expect(tail.lines.map((l) => l.text)).toEqual(["앞"]);
  });

  it("PR #293 r1–r2: the end of a piece lost — a gap, and piece 2's lines are placed at their real time", () => {
    const tail = new LiveTail();
    feed(tail, speech(24_000), 1);
    const plan = tail.plan()!;
    expect(tail.frame(2, 0, streamAt(2, 0), speech(1000), 0)).toEqual({ ok: true, kept: RATE, gap: true });
    expect(tail.apply(plan, [{ start: 0, end: 1, text: "옛 답" }])).toBe(false);
    feed(tail, speech(3000), 2, RATE);
    const p = tail.plan()!;
    tail.apply(p, [{ start: 0.2, end: 2, text: "2번 첫 줄" }]);
    // Piece 2's first line sits at 30.2 s on the meeting — not at 24 s.
    expect(placeAt(tail.lines[0]!.from, tail.starts, new Map(), 30_000)).toBe(30_200);
  });

  it("the buffer keeps the newest 60 s: its front cut voids a planned call, but silence after the last call never sends the same speech again", () => {
    const tail = new LiveTail();
    feed(tail, speech(30_000), 1);
    const plan = tail.plan()!;
    feed(tail, speech(28_000), 2);
    expect(tail.apply(plan, [{ start: 0, end: 1, text: "늦은 답" }])).toBe(true);
    const p2 = tail.plan()!;
    expect(tail.apply(p2, [{ start: 0, end: 1, text: "말" }])).toBe(true);
    // Silence past the 60 s: the front goes (a gap) — and no call for the same speech.
    feed(tail, s16(silence(4000)), 2, 28 * RATE);
    expect(tail.bytes()).toBe(LIVE.bufferMs * (RATE / 1000) * 2);
    expect(tail.gaps).toBeGreaterThanOrEqual(1);
    expect(tail.plan()).toBeUndefined();
    feed(tail, s16(silence(2000)), 2, 32 * RATE);
    expect(tail.plan()).toBeUndefined();
  });

  it("a window across a piece boundary: its lines in the stream, placed in each piece", () => {
    const tail = new LiveTail();
    feed(tail, speech(4000), 1, 26 * RATE);
    feed(tail, speech(3000), 2, 0);
    const plan = tail.plan()!;
    expect(plan.from).toBe(26 * RATE);
    tail.apply(plan, [
      { start: 0.5, end: 3, text: "앞 조각" },
      { start: 4.5, end: 6, text: "뒤 조각" },
    ]);
    expect(tail.lines).toEqual([
      { from: 26.5 * RATE, to: 29 * RATE, text: "앞 조각" },
      { from: 30.5 * RATE, to: 32 * RATE, text: "뒤 조각" },
    ]);
  });

  it("a commit removes exactly the samples its input held — never past them; frames after it are cut", () => {
    const tail = new LiveTail();
    feed(tail, speech(30_000), 1);
    feed(tail, speech(5000), 2);
    const plan = tail.plan()!;
    expect(plan.from).toBe(7 * RATE);
    tail.apply(plan, [
      { start: 0, end: 10, text: "컷 전" },
      { start: 20.5, end: 22.5, text: "컷에 걸침" },
      { start: 22.5, end: 23, text: "컷 뒤" },
      { start: 24, end: 26, text: "다음 조각" },
    ]);
    // Piece 1 stored up to its cut at 28.6 s.
    tail.commit([{ seq: 1, from: 0, to: 28.6 * RATE }]);
    expect(tail.lines.map((l) => l.text)).toEqual(["컷 뒤", "다음 조각"]);
    expect(tail.bytes()).toBe(Math.round((30 - 28.6) * RATE) * 2 + 5 * RATE * 2);
    expect(tail.plan()).toBeDefined();
    // The tail of piece 1 (`flush`): from its cut to the end of its decoded PCM (29.8 s here — the tab's piece was
    // longer): the tab's last 0.2 s of piece 1 stays, and a late frame of it is taken.
    tail.commit([{ seq: 1, from: 28.6 * RATE, to: 29.8 * RATE }]);
    expect(tail.lines.map((l) => l.text)).toEqual(["다음 조각"]);
    const t2 = new LiveTail();
    feed(t2, speech(2000), 1, 0);
    t2.commit([{ seq: 1, from: 0, to: 2.5 * RATE }]);
    expect(t2.frame(1, 2 * RATE, 2 * RATE, speech(1000), 0)).toEqual({
      ok: true,
      kept: 0.5 * RATE,
      gap: false,
    });
    // An answer planned before a commit never brings back what it covered.
    const t3 = new LiveTail();
    feed(t3, speech(4000), 3);
    const p3 = t3.plan()!;
    t3.commit([{ seq: 3, from: 0, to: 2 * RATE }]);
    t3.apply(p3, [
      { start: 0, end: 1.5, text: "확정된 쪽" },
      { start: 2.2, end: 3, text: "남는 쪽" },
    ]);
    expect(t3.lines.map((l) => l.text)).toEqual(["남는 쪽"]);
  });

  it("PR #293 r1: a commit before any sound came still holds for the sound that comes later", () => {
    const tail = new LiveTail();
    tail.commit([{ seq: 1, from: 0, to: 28 * RATE }]);
    expect(tail.heard()).toBe(false);
    expect(tail.frame(1, 27 * RATE, streamAt(1, 27 * RATE), speech(2000), 0)).toEqual({
      ok: true,
      kept: RATE,
      gap: false,
    });
    expect(tail.bytes()).toBe(RATE * 2);
  });

  it("PR #293 r1–r2: after a missing piece, a commit removes only what it covered — a line across into it goes too", () => {
    const tail = new LiveTail();
    feed(tail, speech(10_000), 2, 20 * RATE);
    feed(tail, speech(5000), 3, 0);
    const plan = tail.plan()!;
    tail.apply(plan, [
      { start: 1, end: 5, text: "빠진 조각의 말" },
      { start: 9, end: 11, text: "2번 끝에서 3번으로" },
      { start: 12, end: 14, text: "3번 뒤" },
    ]);
    // Piece 3 stored up to 2.0 s with nothing carried (its piece before is missing).
    tail.commit([{ seq: 3, from: 0, to: 2 * RATE }]);
    expect(tail.lines.map((l) => l.text)).toEqual(["빠진 조각의 말", "3번 뒤"]);
    expect(tail.bytes()).toBe(3 * RATE * 2);
  });

  it("a silent commit (no words) still removes the sound it covered", () => {
    const tail = new LiveTail();
    feed(tail, s16(silence(3000)), 1);
    tail.commit([{ seq: 1, from: 0, to: 3 * RATE }]);
    expect(tail.bytes()).toBe(0);
  });

  it("the next piece's due time comes from the newest frame", () => {
    const tail = new LiveTail();
    expect(tail.dueInMs(0, 30_000)).toBeUndefined();
    tail.frame(1, 28 * RATE, 28 * RATE, speech(1000), 1000);
    expect(tail.dueInMs(1000, 30_000)).toBe(1000);
    expect(tail.dueInMs(1600, 30_000)).toBe(400);
  });
});

describe("receiving budgets (Q3)", () => {
  it("requests and bytes per session, one frame at a time per meeting, two on the server, the memory", () => {
    let t = 0;
    let buffered = 0;
    const gate = new LiveGate(
      () => t,
      () => buffered,
    );
    const a = gate.admit("m1", "s", 32_000);
    expect(a.ok).toBe(true);
    // One at a time per meeting.
    expect(gate.admit("m1", "s", 32_000)).toMatchObject({
      ok: false,
      code: "meeting_live_rate",
      status: 429,
    });
    const b = gate.admit("m2", "s", 32_000);
    // Two on the server.
    expect(gate.admit("m3", "s", 32_000)).toMatchObject({
      ok: false,
      code: "meeting_live_busy",
      status: 503,
    });
    if (a.ok) gate.release(a.ticket, 32_000);
    if (b.ok) gate.release(b.ticket, 32_000);
    expect(gate.inFlight()).toBe(0);
    // Four requests a second: the fifth within the same second is refused; a second later it goes.
    for (let i = 0; i < 3; i++) {
      const r = gate.admit("m1", "s", 2);
      expect(r.ok).toBe(true);
      if (r.ok) gate.release(r.ticket, 2);
    }
    expect(gate.admit("m1", "s", 2)).toMatchObject({ ok: false, code: "meeting_live_rate" });
    t += 1000;
    const r = gate.admit("m1", "s", 2);
    expect(r.ok).toBe(true);
    if (r.ok) gate.release(r.ticket, 2);
    // Bytes: twice real time (64,000 a second), a burst of four seconds of sound — unused reservations are given back.
    t += 10_000;
    const big = gate.admit("m9", "s", 64_000);
    expect(big.ok).toBe(true);
    if (big.ok) gate.release(big.ticket, 2);
    const big2 = gate.admit("m9", "s", 64_000);
    expect(big2.ok).toBe(true);
    if (big2.ok) gate.release(big2.ticket, 64_000);
    // 128,000 at most at once: 2 + 64,000 used, the third full frame waits for the bucket to fill.
    expect(gate.admit("m9", "s", 64_000)).toMatchObject({ ok: false, code: "meeting_live_rate" });
    t += 1000;
    const big3 = gate.admit("m9", "s", 64_000);
    expect(big3.ok).toBe(true);
    if (big3.ok) gate.release(big3.ticket, 64_000);
    // The server's memory for live sound.
    t += 10_000;
    buffered = LIVE.memoryBytes - 10_000;
    expect(gate.admit("m5", "s", 32_000)).toMatchObject({
      ok: false,
      code: "meeting_live_busy",
      status: 503,
    });
    // A discard stops a meeting's frames being received.
    buffered = 0;
    const c = gate.admit("m6", "s", 2);
    gate.abort("m6");
    expect(c.ok && c.ticket.abort.signal.aborted).toBe(true);
    // The close stops every frame being received, a meeting's first one too (review r1).
    const d = gate.admit("m7", "s", 2);
    gate.abortAll();
    expect(d.ok && d.ticket.abort.signal.aborted).toBe(true);
  });
});

/** A child process as `spawnIsolated` returns it, driven by the test: fd 3 written by `answer`, `exit` by `die`. */
function fakeChild() {
  const ee = new EventEmitter();
  const stdin = new PassThrough();
  const fd3 = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buf = "";
  stdin.on("data", (c: Buffer) => {
    buf += c.toString();
    for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
      lines.push(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>);
      buf = buf.slice(nl + 1);
    }
  });
  const child = Object.assign(ee, {
    pid: 999_999_999,
    stdin,
    stdout: new PassThrough(),
    stdio: [stdin, new PassThrough(), new PassThrough(), fd3],
    kill: () => true,
  }) as unknown as LiveChild;
  let dead = false;
  return {
    child,
    lines,
    answer: (o: unknown) => fd3.write(`${typeof o === "string" ? o : JSON.stringify(o)}\n`),
    raw: (s: string) => fd3.write(s),
    die: () => {
      if (dead) return;
      dead = true;
      ee.emit("exit", null, "SIGKILL");
    },
  };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 2000 && !cond(); i++) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
}

describe("the resident worker's protocol (Q5, contract)", () => {
  const setup = (o: { readyMs?: number } = {}) => {
    const f = fakeChild();
    const kills: number[] = [];
    const spawn = vi.fn(() => f.child);
    const make = sandboxedLiveWorker({
      spawn,
      // The group's kill: the fake process exits (never a real signal).
      kill: () => {
        kills.push(1);
        setImmediate(f.die);
      },
      readyMs: o.readyMs ?? 1000,
      exitMs: 1000,
    });
    const w = make({ env: FAKE_ENV, gen: 7, dir: "/tmp/live-7", warm: "/tmp/live-7/in/warm.wav" });
    return { f, w, kills, spawn };
  };

  it("the profile is the transcription step's: -I -S -B live.py, no network, GPU, its in/ read-only, py/ its only write, fd 3", () => {
    const o = liveWorkerOptions(FAKE_ENV, "/tmp/live-1");
    const f = workFolders("/tmp/live-1");
    expect(o.command).toBe(FAKE_ENV.runtime.exe);
    expect(o.args).toEqual(["-I", "-S", "-B", path.join(AUDIO_DIR, "live.py")]);
    expect(LIVE_ENTRY).toBe(path.join(AUDIO_DIR, "live.py"));
    expect(o).toMatchObject({
      read: [f.in],
      write: [f.py],
      network: "none",
      gpu: true,
      noFlagChanges: true,
      extraPipes: 1,
    });
    expect(o.fork).toBeUndefined();
    expect(o.trusted).toEqual([FAKE_ENV.runtime.root, AUDIO_DIR, FAKE_ENV.packages, FAKE_ENV.models.stt]);
    expect(o.env).toMatchObject({ HOME: f.py, TMPDIR: path.join(f.py, "tmp"), HF_HUB_OFFLINE: "1" });
    expect(o.maxRssBytes).toBe(LIVE.workerRssBytes);
    const profile = buildProfile(o);
    expect(profile).not.toContain("process-fork");
    expect(profile).not.toContain("network");
  });

  it("live.py: answers on fd 3 only, temperature 0 only, no conditioning, ready after the warm-up, quits on end of input", () => {
    const src = fs.readFileSync(LIVE_ENTRY, "utf8");
    expect(src).toContain("ANSWER_FD = 3");
    expect(src).toContain("temperature=(0.0,)");
    expect(src).toContain("condition_on_previous_text=False");
    expect(src).toMatch(/os\.dup2\(devnull, 1\)\s*\n\s*os\.dup2\(devnull, 2\)/);
    expect(src).toContain('send({"ready": True');
    expect(src).not.toMatch(/print\(/);
    // Error answers carry type names only.
    expect(src).toContain("error_name(e)");
  });

  it("start: the config line, then `ready` within its own deadline; a request answered once by id and generation", async () => {
    const { f, w } = setup();
    const started = w.start();
    await until(() => f.lines.length === 1);
    expect(f.lines[0]).toEqual({
      packages: FAKE_ENV.packages,
      models: { stt: FAKE_ENV.models.stt },
      warm: "/tmp/live-7/in/warm.wav",
      language: "ko",
    });
    f.answer({ ready: true, secs: 2.8 });
    expect(await started).toBe(true);
    expect(w.alive()).toBe(true);
    const a = w.request("/tmp/live-7/in/tail-1.wav", "ko", 1500);
    await until(() => f.lines.length === 2);
    expect(f.lines[1]).toEqual({ id: 1, gen: 7, wav: "/tmp/live-7/in/tail-1.wav", language: "ko" });
    f.answer({ id: 1, gen: 7, segments: [{ start: 0, end: 1.5, text: "말" }], secs: 0.6 });
    expect(await a).toEqual({ ok: true, segments: [{ start: 0, end: 1.5, text: "말" }], secs: 0.6 });
    // An error answer: that request failed; the worker goes on.
    const b = w.request("/x.wav", null, 1500);
    await until(() => f.lines.length === 3);
    f.answer({ id: 2, gen: 7, error: "ValueError" });
    expect(await b).toEqual({ ok: false, code: "error" });
    expect(w.alive()).toBe(true);
  });

  it("another id or generation, a broken line, an over-long line: killed (protocol)", async () => {
    for (const bad of [
      { id: 9, gen: 7, segments: [], secs: 0 },
      { id: 1, gen: 6, segments: [], secs: 0 },
      "not json",
      { id: 1, gen: 7, segments: [{ start: -1, end: 1, text: "x" }], secs: 0 },
      { id: null, gen: null, error: "BadRequest" },
    ]) {
      const { f, w, kills } = setup();
      const s = w.start();
      await until(() => f.lines.length === 1);
      f.answer({ ready: true });
      await s;
      const a = w.request("/x.wav", "ko", 1500);
      await until(() => f.lines.length === 2);
      f.answer(bad);
      expect(await a).toEqual({ ok: false, code: "protocol" });
      expect(kills.length).toBe(1);
      await w.stop();
      expect(w.alive()).toBe(false);
    }
    const { f, w, kills } = setup();
    const s = w.start();
    await until(() => f.lines.length === 1);
    f.answer({ ready: true });
    await s;
    const a = w.request("/x.wav", "ko", 1500);
    await until(() => f.lines.length === 2);
    f.raw("x".repeat(LIVE.lineBytes + 1));
    expect(await a).toEqual({ ok: false, code: "protocol" });
    expect(kills.length).toBe(1);
  });

  it("past its budget: killed, the request ends once (a late answer changes nothing); stop() waits for the exit", async () => {
    const { f, w, kills } = setup();
    const s = w.start();
    await until(() => f.lines.length === 1);
    f.answer({ ready: true });
    await s;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const a = w.request("/x.wav", "ko", 1500);
      await vi.advanceTimersByTimeAsync(1500);
      expect(await a).toEqual({ ok: false, code: "timeout" });
    } finally {
      vi.useRealTimers();
    }
    expect(kills.length).toBe(1);
    f.answer({ id: 1, gen: 7, segments: [], secs: 9 });
    expect(await w.stop()).toBe("exited");
    await w.exited();
    expect(w.alive()).toBe(false);
    expect(await w.request("/y.wav", "ko", 1500)).toEqual({ ok: false, code: "exit" });
  });

  it("gone during a request: `exit`; no `ready` within the deadline, or `ready: false`: the start fails and the process is stopped", async () => {
    const one = setup();
    const s = one.w.start();
    await until(() => one.f.lines.length === 1);
    one.f.answer({ ready: true });
    await s;
    const a = one.w.request("/x.wav", "ko", 1500);
    one.f.die();
    expect(await a).toEqual({ ok: false, code: "exit" });

    const two = setup({ readyMs: 20 });
    expect(await two.w.start()).toBe(false);
    expect(two.kills.length).toBe(1);
    expect(two.w.alive()).toBe(false);

    const three = setup();
    const s3 = three.w.start();
    await until(() => three.f.lines.length === 1);
    three.f.answer({ ready: false, error: "ImportError" });
    expect(await s3).toBe(false);
    expect(three.kills.length).toBe(1);

    // No sandbox here: nothing ran.
    const four = sandboxedLiveWorker({
      spawn: () => {
        throw new Error("SandboxUnavailable");
      },
    })({ env: FAKE_ENV, gen: 1, dir: "/tmp/x", warm: "/tmp/x/w.wav" });
    expect(await four.start()).toBe(false);
  });

  it("PR #293 r1: an exit not seen within the deadline is `timeout`; `exited()` waits for the real exit", async () => {
    const f = fakeChild();
    const make = sandboxedLiveWorker({ spawn: () => f.child, kill: () => undefined, exitMs: 20 });
    const w = make({ env: FAKE_ENV, gen: 1, dir: "/tmp/x", warm: "/tmp/x/w.wav" });
    const s = w.start();
    await until(() => f.lines.length === 1);
    f.answer({ ready: true });
    await s;
    expect(await w.stop()).toBe("timeout");
    let gone = false;
    void w.exited().then(() => (gone = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(gone).toBe(false);
    f.die();
    await until(() => gone);
  });

  it("PR #293 r2: an `error` of a child that started is not its exit — only `exit` is", async () => {
    const f = fakeChild();
    const make = sandboxedLiveWorker({ spawn: () => f.child, kill: () => undefined, exitMs: 30 });
    const w = make({ env: FAKE_ENV, gen: 1, dir: "/tmp/x", warm: "/tmp/x/w.wav" });
    const s = w.start();
    await until(() => f.lines.length === 1);
    f.answer({ ready: true });
    await s;
    // The kill could not be sent: an `error`, no `exit`.
    (f.child as unknown as EventEmitter).emit("error", new Error("EPERM"));
    expect(await w.stop()).toBe("timeout");
    let gone = false;
    void w.exited().then(() => (gone = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(gone).toBe(false);
    f.die();
    await until(() => gone);
    // A child that never started (no pid): its `error` is its end.
    const g = fakeChild();
    (g.child as { pid?: number }).pid = undefined;
    const w2 = sandboxedLiveWorker({ spawn: () => g.child, kill: () => undefined, readyMs: 5000 })({
      env: FAKE_ENV,
      gen: 2,
      dir: "/tmp/y",
      warm: "/tmp/y/w.wav",
    });
    const s2 = w2.start();
    (g.child as unknown as EventEmitter).emit("error", new Error("ENOENT"));
    expect(await s2).toBe(false);
    expect(await w2.stop()).toBe("exited");
  });

  it("PR #293 r2: stopped during its warm-up, the start ends at once (not at the warm-up's deadline)", async () => {
    const f = fakeChild();
    const make = sandboxedLiveWorker({
      spawn: () => f.child,
      kill: () => undefined,
      readyMs: 60_000,
      exitMs: 30,
    });
    const w = make({ env: FAKE_ENV, gen: 1, dir: "/tmp/x", warm: "/tmp/x/w.wav" });
    const began = Date.now();
    const s = w.start();
    await until(() => f.lines.length === 1);
    const stopped = w.stop();
    expect(await s).toBe(false);
    expect(Date.now() - began).toBeLessThan(1000);
    // Its exit never came: `timeout`, and `exited()` still waits.
    expect(await stopped).toBe("timeout");
    let gone = false;
    void w.exited().then(() => (gone = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(gone).toBe(false);
    f.die();
    await until(() => gone);
  });

  it("fd 3 is split into lines; a line too long is refused before its newline", () => {
    const s = new PassThrough();
    const got: string[] = [];
    let over = 0;
    lineReader(
      s,
      10,
      (l) => got.push(l),
      () => over++,
    );
    s.write("abc\nde");
    s.write("f\n");
    expect(got).toEqual(["abc", "def"]);
    s.write("0123456789A");
    expect(over).toBe(1);
    s.write("\nmore\n");
    expect(got).toEqual(["abc", "def"]);
  });
});
