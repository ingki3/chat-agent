import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AUDIO_DIR } from "../src/audio/packages.js";
import { workFolders } from "../src/audio/runner.js";
import { buildProfile } from "../src/isolation/sandbox.js";
import {
  LIVE_ENTRY,
  LIVE_PARENT_ENV,
  LIVE_TOKEN_ARG,
  lineReader,
  readProc,
  reapLeftWorkers,
  liveWorkerOptions,
  sandboxedLiveWorker,
  type LiveChild,
} from "../src/meetings/live-worker.js";
import {
  GUARD_END_MS,
  LIVE,
  LiveGate,
  LiveTail,
  HALLUCINATED_PHRASES,
  filterAnswer,
  hallucinated,
  keptSegments,
  speechIn,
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
    expect(tail.apply(p1, [{ start: 0, end: 2.5, text: "말" }], "ko").status).toBe("shown");
    // Silence keeps coming: no new speech — nothing.
    for (let k = 0; k < 5; k++) {
      feed(tail, s16(silence(1000)), 1, Math.round(3.3 * RATE) + k * RATE);
      expect(tail.plan()).toBeUndefined();
    }
    // New speech: a call again.
    feed(tail, s16(syllables(1500, -30)), 1, Math.round(8.3 * RATE));
    expect(tail.plan()).toBeDefined();
  });

  it("RT4: a last word cut by the end rule is sent again once sound follows it — then not again", () => {
    // The r3 repro: a 2 s input whose word at [1.80, 1.98) s ends the input (the end rule drops it).
    const tail = new LiveTail();
    feed(
      tail,
      s16(cat(syllables(1500, -30), silence(300), syllables(180, -32, { syllableMs: 180, periodMs: 180 }))),
    );
    feed(tail, s16(silence(20)), 1, ms(1980));
    const p1 = tail.plan()!;
    expect(p1).toBeDefined();
    tail.apply(p1, [{ start: 0, end: 1.5, text: "문장" }], "ko");
    // Two seconds of silence follow: the word now has its right side and lies past the last input's end less 0.3 s.
    feed(tail, s16(silence(2000)), 1, ms(2000));
    const p2 = tail.plan()!;
    expect(p2).toBeDefined();
    expect(p2.inputMs).toBeGreaterThan(2400);
    tail.apply(
      p2,
      [
        { start: 0, end: 1.5, text: "문장" },
        { start: 1.8, end: 1.98, text: "네" },
      ],
      "ko",
    );
    expect(tail.lines.map((l) => l.text)).toEqual(["문장", "네"]);
    // More silence: nothing more.
    feed(tail, s16(silence(2000)), 1, ms(4000));
    expect(tail.plan()).toBeUndefined();
  });

  it("RT5: low hum and a steady tone between silences may be sent (a saving only) — their hallucination is never shown", () => {
    // A 120 Hz tone of 0.5 s between silences passes the speech check (RT5 makes that no defect) ...
    const tone = new Float64Array(ms(500)).map((_, i) => 3000 * Math.sin((2 * Math.PI * 120 * i) / RATE));
    const tail = new LiveTail();
    feed(tail, s16(cat(silence(1000), tone, silence(1000))));
    const plan = tail.plan()!;
    expect(plan).toBeDefined();
    // ... and what Whisper makes of it is filtered.
    expect(tail.apply(plan, [{ start: 1, end: 1.5, text: "감사합니다." }], "ko").status).toBe("filtered");
    expect(tail.lines).toEqual([]);
  });
});

describe("the output filter (RT5)", () => {
  it("a segment of known hallucinated phrases only, or not in Korean writing: not shown; with other words: shown", () => {
    const table: [string, boolean][] = [
      ["감사합니다.", true],
      ["감사합니다", true],
      [" 감사 합니다 !", true],
      ["다음 영상에서 만나요.", true],
      ["시청해 주셔서 감사합니다.", true],
      ["시청해주셔서 감사합니다", true],
      ["감사합니다. 다음 영상에서 만나요.", true],
      ["구독과 좋아요 부탁드립니다", true],
      ["감사합니다. 오늘 회의는 여기까지입니다.", false],
      // ① measurement's "요ぜ": in the list (Korean and kana in one word).
      ["요ぜ", true],
      ["ありがとうございました", true],
      ["Спасибо", true],
      ["谢谢", true],
      // A Korean sentence with a foreign word in it is Korean (PR #293 r4).
      ["새 제품 이름은 さくら입니다.", false],
      ["API 키를 바꿨어요", false],
      ["OK", false],
      ["3번 안건", false],
    ];
    for (const [text, want] of table) expect(hallucinated(text, "ko"), text).toBe(want);
    // Another language (or auto): the phrase list only.
    expect(hallucinated("ありがとう", null)).toBe(false);
    expect(hallucinated("감사합니다", null)).toBe(true);
    expect(HALLUCINATED_PHRASES).toContain("다음 영상에서 만나요");
  });

  it("PR #293 r4: a phrase repeated any number of times is still only that phrase (100, 101, 1000)", () => {
    for (const n of [100, 101, 1000])
      expect(hallucinated("감사합니다. ".repeat(n), "ko"), String(n)).toBe(true);
    expect(hallucinated(`${"감사합니다. ".repeat(500)}회의를 마칩니다`, "ko")).toBe(false);
  });

  it("PR #293 r4–r5: another writing is judged by segment (the Korean sentences stay); a closing word after a sentence stays", () => {
    const tail = new LiveTail();
    feed(tail, s16(syllables(6000, -30)));
    const p = tail.plan()!;
    expect(
      tail.apply(
        p,
        [
          { start: 0, end: 2, text: "다음 안건은 예산입니다." },
          { start: 2, end: 3.5, text: "새 제품 이름은 さくら입니다." },
          { start: 3.5, end: 4.5, text: "ありがとうございました" },
          { start: 4.5, end: 5.2, text: "감사합니다." },
        ],
        "ko",
      ),
    ).toEqual({ status: "shown", added: 3 });
    expect(tail.lines.map((l) => l.text)).toEqual([
      "다음 안건은 예산입니다.",
      "새 제품 이름은 さくら입니다.",
      "감사합니다.",
    ]);
  });

  it("PR #293 r5: known phrases are judged on the whole answer — however it was split; before any cut for display", () => {
    const S = (text: string, start = 0, end = 1) => ({ start, end, text });
    // A known phrase split in two segments: the whole answer goes.
    expect(filterAnswer([S("다음 영상에서", 0, 1), S("만나요.", 1, 2)], "ko")).toEqual({
      segments: [],
      filtered: true,
    });
    // A sentence and a closing word: both stay.
    expect(
      filterAnswer([S("오늘 회의는 여기까지입니다.", 0, 2), S("감사합니다.", 2, 3)], "ko").segments.map(
        (x) => x.text,
      ),
    ).toEqual(["오늘 회의는 여기까지입니다.", "감사합니다."]);
    // 400 times (2,400 characters — past a segment's display length): judged on the text as it came.
    expect(filterAnswer([S("감사합니다. ".repeat(400))], "ko").filtered).toBe(true);
    const tail = new LiveTail();
    feed(tail, s16(syllables(3000, -30)));
    const p = tail.plan()!;
    expect(tail.apply(p, [S("감사합니다. ".repeat(400), 0, 2)], "ko")).toEqual({
      status: "filtered",
      added: 0,
    });
    // Only another writing: filtered; with Korean in the same answer: that segment alone goes.
    expect(filterAnswer([S("ありがとうございました")], "ko").filtered).toBe(true);
    expect(filterAnswer([S("회의를 시작합니다"), S("谢谢")], "ko").segments.map((x) => x.text)).toEqual([
      "회의를 시작합니다",
    ]);
  });

  it("an answer every segment of which is dropped changes nothing shown, and still counts as processed", () => {
    const tail = new LiveTail();
    feed(tail, s16(syllables(3000, -30)));
    const p1 = tail.plan()!;
    tail.apply(p1, [{ start: 0, end: 2, text: "회의를 시작합니다" }], "ko");
    feed(tail, s16(cat(syllables(1500, -30), silence(500))), 1, ms(3000));
    const p2 = tail.plan()!;
    expect(
      tail.apply(
        p2,
        [
          { start: 3.2, end: 4.2, text: "감사합니다." },
          { start: 4.2, end: 4.5, text: "요ぜ" },
        ],
        "ko",
      ).status,
    ).toBe("filtered");
    expect(tail.lines.map((l) => l.text)).toEqual(["회의를 시작합니다"]);
    // Not called again for the same sound.
    expect(tail.plan()).toBeUndefined();
  });

  it("PR #293 r4: a call's window is one copy of the chunks it reaches — 56 s held stays within the live memory", () => {
    const tail = new LiveTail();
    // 56 one-second frames: piece 1's 30 s, then piece 2's 26 s, the stream continuous.
    for (let k = 0; k < 56; k++) {
      const [seq, sample] = k < 30 ? [1, k * RATE] : [2, (k - 30) * RATE];
      expect(tail.frame(seq, sample, k * RATE, s16(syllables(1000, -30)), 0).ok).toBe(true);
    }
    expect(tail.bytes()).toBe(56 * RATE * 2);
    const p = tail.plan()!;
    expect(p.inputMs).toBeLessThanOrEqual(LIVE.windowMs);
    // Its input is a view of that one copy: at most the 28 s window and the one frame it starts in.
    expect(p.pcm.buffer.byteLength).toBeLessThanOrEqual((LIVE.windowMs / 1000 + 1) * RATE * 2);
    expect(tail.bytes() + p.pcm.buffer.byteLength).toBeLessThanOrEqual(LIVE.memoryBytes);
  });
});

describe("the tail (RT1–RT4)", () => {
  const speech = (lenMs: number) => s16(syllables(lenMs, -30));

  it("order: a repeat is taken as nothing, an overlap refused; the next piece continuing the stream is no doubt", () => {
    const tail = new LiveTail();
    const one = speech(1000);
    expect(tail.frame(1, 0, 0, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    expect(tail.frame(1, 0, 0, one, 0)).toEqual({ ok: true, kept: 0, gap: false });
    expect(tail.frame(1, RATE / 2, RATE / 2, one, 0)).toEqual({ ok: false, code: "meeting_live_order" });
    expect(tail.frame(1, RATE, RATE, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    expect(tail.frame(2, 0, 2 * RATE, one, 0)).toEqual({ ok: true, kept: RATE, gap: false });
    expect(tail.bytes()).toBe(3 * RATE * 2);
    expect(tail.frame(1, 5 * RATE, 5 * RATE, one, 0)).toEqual({ ok: true, kept: 0, gap: false });
  });

  it("RT2: every doubt about continuity drops everything — PCM, lines, the call under way", () => {
    type Case = [string, (t: LiveTail) => ReturnType<LiveTail["frame"]>];
    const cases: Case[] = [
      // A hole in the stream (a frame lost), inside a piece.
      ["hole", (t) => t.frame(1, 5 * RATE, 5 * RATE, speech(1000), 0)],
      // A piece's end lost: piece 2 at 0, but 6 s later in the stream.
      ["piece end lost", (t) => t.frame(2, 0, 9 * RATE, speech(1000), 0)],
      // The tab's `reset`.
      ["reset", (t) => t.frame(1, 4 * RATE, 4 * RATE, speech(1000), 0, true)],
      // A late boundary with its `reset` lost: piece 2 starts (at − sample) before piece 1's last received end.
      ["late boundary", (t) => t.frame(2, RATE / 2, 4 * RATE, speech(1000), 0)],
    ];
    for (const [name, step] of cases) {
      const tail = new LiveTail();
      feed(tail, speech(3000), 1);
      const plan = tail.plan()!;
      tail.apply(plan, [{ start: 0.1, end: 2.5, text: "앞" }], "ko");
      feed(tail, speech(1000), 1, 3 * RATE);
      const p2 = tail.plan();
      const g = tail.gen;
      const r = step(tail);
      expect(r.ok && r.gap, name).toBe(true);
      expect(tail.gen, name).toBe(g + 1);
      expect(tail.lines, name).toEqual([]);
      expect(tail.bytes(), name).toBe(RATE * 2);
      if (p2) expect(tail.apply(p2, [{ start: 0, end: 1, text: "늦음" }], "ko").status, name).toBe("stale");
    }
    // Past 60 s held: everything starts over from that frame.
    const tail = new LiveTail();
    feed(tail, speech(30_000), 1);
    feed(tail, speech(30_000), 2);
    const plan = tail.plan()!;
    tail.apply(plan, [{ start: 0, end: 1, text: "줄" }], "ko");
    const r = tail.frame(3, 0, streamAt(3, 0), speech(1000), 0);
    expect(r).toEqual({ ok: true, kept: RATE, gap: true });
    expect(tail.lines).toEqual([]);
    expect(tail.bytes()).toBe(RATE * 2);
  });

  it("RT1: a commit of piece K drops every chunk and line of pieces ≤ K — no cut, no sample range", () => {
    const tail = new LiveTail();
    feed(tail, speech(30_000), 1);
    feed(tail, speech(5000), 2);
    const plan = tail.plan()!;
    tail.apply(
      plan,
      [
        { start: 0, end: 10, text: "1번" },
        { start: 22.5, end: 23.5, text: "1번 끝에서 2번으로" },
        { start: 24, end: 26, text: "2번" },
      ],
      "ko",
    );
    tail.commit(1);
    expect(tail.lines.map((l) => l.text)).toEqual(["2번"]);
    expect(tail.bytes()).toBe(5 * RATE * 2);
    expect(tail.confirmedSeq).toBe(1);
    // A late frame of piece 1: not taken.
    expect(tail.frame(1, 29 * RATE, 29 * RATE, speech(500), 0)).toEqual({ ok: true, kept: 0, gap: false });
    // Piece 2's own commit: everything of it goes; an answer planned before it never brings it back.
    const p2 = (() => {
      feed(tail, speech(1000), 2, 5 * RATE);
      return tail.plan();
    })();
    tail.commit(2);
    expect(tail.lines).toEqual([]);
    expect(tail.bytes()).toBe(0);
    if (p2) {
      tail.apply(p2, [{ start: 0, end: 1, text: "확정된 쪽" }], "ko");
      expect(tail.lines).toEqual([]);
    }
  });

  it("RT1: a commit before any sound came — that piece's frames are not taken; a missing piece before it goes too", () => {
    const tail = new LiveTail();
    tail.commit(1);
    expect(tail.heard()).toBe(false);
    expect(tail.frame(1, 27 * RATE, streamAt(1, 27 * RATE), speech(2000), 0)).toEqual({
      ok: true,
      kept: 0,
      gap: false,
    });
    expect(tail.bytes()).toBe(0);
    // Piece 2 (missing on the server) and piece 3; piece 3's commit takes piece 2 with it.
    feed(tail, speech(3000), 2, 0);
    feed(tail, speech(2000), 3, 0);
    const p = tail.plan()!;
    tail.apply(
      p,
      [
        { start: 0, end: 2, text: "2번" },
        { start: 3, end: 4.5, text: "3번" },
      ],
      "ko",
    );
    tail.commit(3);
    expect(tail.lines).toEqual([]);
    expect(tail.bytes()).toBe(0);
  });

  it("RT4: the newest 28 s at most; an answer replaces every line not ending before its window", () => {
    const tail = new LiveTail();
    feed(tail, speech(26_000), 1);
    const p1 = tail.plan()!;
    expect(p1.from).toBe(0);
    tail.apply(p1, [{ start: 0, end: 25.5, text: "긴 줄" }], "ko");
    feed(tail, speech(2250), 1, 26 * RATE);
    const p2 = tail.plan()!;
    // 28.25 s held: the window is the newest 28 s — it starts inside the line, which it replaces (no duplicate).
    expect(p2.from).toBe(0.25 * RATE);
    expect(p2.inputMs).toBeLessThanOrEqual(LIVE.windowMs);
    tail.apply(p2, [{ start: 0, end: 27, text: "새 줄" }], "ko");
    expect(tail.lines.map((l) => l.text)).toEqual(["새 줄"]);
    // A line ending before a later window stays; one overlapping it is the window's.
    const t2 = new LiveTail();
    feed(t2, speech(26_000), 1);
    const q1 = t2.plan()!;
    t2.apply(
      q1,
      [
        { start: 0, end: 5, text: "A" },
        { start: 5, end: 20, text: "B" },
      ],
      "ko",
    );
    feed(t2, speech(20_000), 2, 0, 0, 26 * RATE);
    const q2 = t2.plan()!;
    expect(q2.from).toBe(18 * RATE);
    t2.apply(q2, [{ start: 1, end: 20, text: "C" }], "ko");
    expect(t2.lines.map((l) => l.text)).toEqual(["A", "C"]);
  });

  it("a window across a piece boundary: each line knows the piece it starts in", () => {
    const tail = new LiveTail();
    feed(tail, speech(4000), 1, 26 * RATE);
    feed(tail, speech(3000), 2, 0);
    const plan = tail.plan()!;
    tail.apply(
      plan,
      [
        { start: 0.5, end: 3, text: "앞 조각" },
        { start: 4.5, end: 6, text: "뒤 조각" },
      ],
      "ko",
    );
    expect(tail.lines.map((l) => [l.seq, l.text])).toEqual([
      [1, "앞 조각"],
      [2, "뒤 조각"],
    ]);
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
    // PR #293 r6: a clock set back never takes tokens away — a second after the old moment, four requests again.
    t = 100_000;
    for (let i = 0; i < 4; i++) {
      const g = gate.admit("mc", "s", 2);
      expect(g.ok).toBe(true);
      if (g.ok) gate.release(g.ticket, 2);
    }
    t = 95_000;
    expect(gate.admit("mc", "s", 2).ok).toBe(false);
    t = 101_000;
    const back = gate.admit("mc", "s", 2);
    expect(back.ok).toBe(true);
    if (back.ok) gate.release(back.ticket, 2);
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

/** A process read as `ps` would: the fake child's start time (the owner file records it). */
const okRead = () => ({
  pgid: 999_999_999,
  started: "Sun Dec  6 21:00:00 2026",
  command: "python3 -I -S -B live.py",
});
const workerDirs: string[] = [];
afterAll(() => {
  for (const d of workerDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
/** A worker's generation folder (its owner file goes there). */
function workerDir(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-live-gen-")));
  workerDirs.push(d);
  return d;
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
      read: okRead,
      spawn,
      // The group's kill: the fake process exits (never a real signal).
      kill: () => {
        kills.push(1);
        setImmediate(f.die);
      },
      readyMs: o.readyMs ?? 1000,
      exitMs: 1000,
    });
    const w = make({ env: FAKE_ENV, gen: 7, dir: workerDir(), warm: "/tmp/live-7/in/warm.wav" });
    return { f, w, kills, spawn };
  };

  it("the profile is the transcription step's: -I -S -B live.py, no network, GPU, its in/ read-only, py/ its only write, fd 3", () => {
    const o = liveWorkerOptions(FAKE_ENV, "/tmp/live-1");
    const f = workFolders("/tmp/live-1");
    expect(o.command).toBe(FAKE_ENV.runtime.exe);
    expect(o.args.slice(0, 4)).toEqual(["-I", "-S", "-B", path.join(AUDIO_DIR, "live.py")]);
    // Its own random token last (PR #293 r6), live.py never reading it.
    expect(o.args.at(-1)).toMatch(/^--agentlee-live=[0-9a-f]{32}$/);
    expect(o.args).toHaveLength(5);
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
      read: okRead,
      spawn: () => {
        throw new Error("SandboxUnavailable");
      },
    })({ env: FAKE_ENV, gen: 1, dir: workerDir(), warm: "/tmp/x/w.wav" });
    expect(await four.start()).toBe(false);
  });

  it("PR #293 r1: an exit not seen within the deadline is `timeout`; `exited()` waits for the real exit", async () => {
    const f = fakeChild();
    const make = sandboxedLiveWorker({
      read: okRead,
      spawn: () => f.child,
      kill: () => undefined,
      exitMs: 20,
    });
    const w = make({ env: FAKE_ENV, gen: 1, dir: workerDir(), warm: "/tmp/x/w.wav" });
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
    const make = sandboxedLiveWorker({
      read: okRead,
      spawn: () => f.child,
      kill: () => undefined,
      exitMs: 30,
    });
    const w = make({ env: FAKE_ENV, gen: 1, dir: workerDir(), warm: "/tmp/x/w.wav" });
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
    const w2 = sandboxedLiveWorker({
      read: okRead,
      spawn: () => g.child,
      kill: () => undefined,
      readyMs: 5000,
    })({
      env: FAKE_ENV,
      gen: 2,
      dir: workerDir(),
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
      read: okRead,
      spawn: () => f.child,
      kill: () => undefined,
      readyMs: 60_000,
      exitMs: 30,
    });
    const w = make({ env: FAKE_ENV, gen: 1, dir: workerDir(), warm: "/tmp/x/w.wav" });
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

  /** A python3 on this machine (the tests of live.py's watch and of the reaping need a real process). */
  const python = () =>
    ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find((p) => fs.existsSync(p));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const killQuietly = (...pids: number[]) => {
    for (const pid of pids)
      try {
        if (pid) process.kill(pid, "SIGKILL");
      } catch {
        // already gone
      }
  };

  /**
   * live.py's own watch, imported (its `main` does not run on import), in a process whose parent is a python that gives
   * it its pid as the server does (`AGENTLEE_LIVE_PARENT`), then a decode that never returns (no model: a wait forever).
   * `late`: the watch begins only after the parent was killed. Returns whether the process left.
   */
  async function watchCase(py: string, late: boolean): Promise<boolean> {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-live-watch-")));
    const harness = path.join(dir, "harness.py");
    fs.writeFileSync(
      harness,
      [
        "import sys, threading, time",
        `sys.path.insert(0, ${JSON.stringify(AUDIO_DIR)})`,
        "import live",
        ...(late
          ? ["print('ready', flush=True)", "time.sleep(0.5)", "live.start_watch(0.05)"]
          : ["live.start_watch(0.05)", "print('ready', flush=True)"]),
        "threading.Event().wait()",
      ].join("\n"),
    );
    const parent = spawn(
      py,
      [
        "-c",
        [
          "import os, subprocess, sys, time",
          `p = subprocess.Popen([sys.executable, ${JSON.stringify(harness)}], stdout=subprocess.PIPE, env={**os.environ, ${JSON.stringify(LIVE_PARENT_ENV)}: str(os.getpid())})`,
          "p.stdout.readline()",
          "print(p.pid, flush=True)",
          "time.sleep(60)",
        ].join("\n"),
      ],
      { stdio: ["ignore", "pipe", "ignore"], detached: true },
    );
    let child = 0;
    try {
      child = await new Promise<number>((resolve, reject) => {
        let out = "";
        parent.stdout!.on("data", (c: Buffer) => {
          out += c.toString();
          if (out.includes("\n")) resolve(Number(out.trim()));
        });
        parent.on("exit", () => reject(new Error("parent ended")));
        setTimeout(() => reject(new Error("no pid")), 10_000);
      });
      expect(alive(child)).toBe(true);
      process.kill(parent.pid!, "SIGKILL");
      for (let i = 0; i < 200 && alive(child); i++) await new Promise((r) => setTimeout(r, 25));
      return !alive(child);
    } finally {
      killQuietly(child, parent.pid!);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("PR #293 r3–r4: live.py leaves at once when its server is gone — during a decode that never returns, and when the server was gone before the watch began", async () => {
    const py = python();
    if (!py) return;
    expect(await watchCase(py, false)).toBe(true);
    expect(await watchCase(py, true)).toBe(true);
  });

  it("PR #293 r4–r6: a worker an earlier server left is reaped only when it is the very process recorded — its token last", async () => {
    const py = python();
    if (!py || readProc(process.pid) === "unknown") return;
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-live-reap-")));
    const tok = () => crypto.randomBytes(16).toString("hex");
    const [tOld, tKo, tReused, tNotLast, tOther] = [tok(), tok(), tok(), tok(), tok()];
    // Real processes, each the leader of its own group; the paths before the token do not matter (a Korean one too).
    const run = (...args: string[]) =>
      spawn(py, ["-c", "import time; time.sleep(60)", ...args], { stdio: "ignore", detached: true });
    const old = run("/old/release/apps/server/audio/live.py", `${LIVE_TOKEN_ARG}${tOld}`);
    const ko = run("/설치/새 릴리스/apps/server/audio/live.py", `${LIVE_TOKEN_ARG}${tKo}`);
    const reused = run("/a/live.py", `${LIVE_TOKEN_ARG}${tReused}`);
    const notLast = run("/a/live.py", `${LIVE_TOKEN_ARG}${tNotLast}`, "more");
    const other = run("/a/live.py.bak", `${LIVE_TOKEN_ARG}${tOther}`);
    const procs = [old, ko, reused, notLast, other];
    try {
      await new Promise((r) => setTimeout(r, 300));
      const started = (pid: number) => {
        const p = readProc(pid);
        if (typeof p !== "object") throw new Error("ps");
        return p.started;
      };
      const owner = (n: string, o: { pid: number; started: string; token: string }) => {
        fs.mkdirSync(path.join(scratch, n));
        fs.writeFileSync(path.join(scratch, n, "owner.json"), JSON.stringify(o));
      };
      // Ours, as recorded (an earlier release's paths, a Korean one): reaped.
      owner("live-1-old", { pid: old.pid!, started: started(old.pid!), token: tOld });
      owner("live-2-ko", { pid: ko.pid!, started: started(ko.pid!), token: tKo });
      // The same pid, another start time (a pid used again): not ours.
      owner("live-3-reused", { pid: reused.pid!, started: "Thu Jan 1 00:00:00 2026", token: tReused });
      // The token not last on the line: not ours.
      owner("live-4-notlast", { pid: notLast.pid!, started: started(notLast.pid!), token: tNotLast });
      // Another token than the process's (`…/live.py.bak` started with its own): not ours.
      owner("live-5-other", { pid: other.pid!, started: started(other.pid!), token: tok() });
      // This server, a folder without an owner file, one that is not a live folder: nothing.
      owner("live-6-self", { pid: process.pid, started: started(process.pid), token: tok() });
      fs.mkdirSync(path.join(scratch, "live-7-none"));
      fs.mkdirSync(path.join(scratch, "step-x"));
      const r = reapLeftWorkers(scratch);
      expect(r.unread).toBe(false);
      // Each killed one counts only once seen gone; not yet: kept for the next pass, then counted.
      const killed = new Set(r.killed);
      let left = new Set(r.kept);
      for (let i = 0; i < 20 && left.size; i++) {
        await new Promise((x) => setTimeout(x, 50));
        const again = reapLeftWorkers(scratch, { only: left });
        for (const k of again.killed) killed.add(k);
        left = new Set(again.kept);
      }
      expect(left.size).toBe(0);
      expect([...killed].sort()).toEqual([old.pid!, ko.pid!].sort());
      // (Our own children here: gone once Node has reaped them.)
      for (let i = 0; i < 100 && (alive(old.pid!) || alive(ko.pid!)); i++)
        await new Promise((x) => setTimeout(x, 20));
      expect(alive(old.pid!) || alive(ko.pid!)).toBe(false);
      for (const p of [reused, notLast, other]) expect(alive(p.pid!)).toBe(true);
      expect(alive(process.pid)).toBe(true);
    } finally {
      killQuietly(...procs.map((p) => p.pid!));
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("PR #293 r5–r6: what cannot be told now is kept — `ps` failed, the kill failed or not seen done, an owner file unreadable, the list unread", () => {
    const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-live-reap-")));
    try {
      const token = "0123456789abcdef0123456789abcdef";
      const rec = { pid: 4242, started: "Sun Dec 6 21:00:00 2026", token };
      for (const n of ["live-1-a", "live-2-b"]) {
        fs.mkdirSync(path.join(scratch, n));
        fs.writeFileSync(path.join(scratch, n, "owner.json"), JSON.stringify(rec));
      }
      expect(reapLeftWorkers(scratch, { read: () => "unknown", kill: () => undefined })).toEqual({
        killed: [],
        kept: ["live-1-a", "live-2-b"],
        unread: false,
      });
      const same = {
        pgid: 4242,
        started: rec.started,
        command: `/py -I -S -B /a/live.py ${LIVE_TOKEN_ARG}${token}`,
      };
      const only = new Set(["live-2-b"]);
      const eperm = () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      };
      expect(reapLeftWorkers(scratch, { read: () => same, kill: eperm, only })).toEqual({
        killed: [],
        kept: ["live-2-b"],
        unread: false,
      });
      // Signalled but still there (the same pid and start time): not counted yet.
      expect(reapLeftWorkers(scratch, { read: () => same, kill: () => undefined, only }).kept).toEqual([
        "live-2-b",
      ]);
      // Signalled and seen gone: counted.
      let reads = 0;
      const goneAfter = () => (reads++ === 0 ? same : ("gone" as const));
      expect(reapLeftWorkers(scratch, { read: goneAfter, kill: () => undefined, only })).toEqual({
        killed: [4242],
        kept: [],
        unread: false,
      });
      expect(fs.existsSync(path.join(scratch, "live-2-b", "owner.json"))).toBe(true);
      // An owner file that cannot be read (not missing): kept. A missing one: nothing.
      fs.chmodSync(path.join(scratch, "live-1-a", "owner.json"), 0o000);
      fs.mkdirSync(path.join(scratch, "live-3-none"));
      expect(reapLeftWorkers(scratch, { read: () => "gone", kill: () => undefined }).kept).toEqual([
        "live-1-a",
      ]);
      fs.chmodSync(path.join(scratch, "live-1-a", "owner.json"), 0o600);
      // The list itself unread: everything stays (`unread`).
      fs.chmodSync(scratch, 0o000);
      try {
        expect(reapLeftWorkers(scratch, { read: () => "gone", kill: () => undefined })).toMatchObject({
          unread: true,
        });
      } finally {
        fs.chmodSync(scratch, 0o700);
      }
      // No scratch folder at all: nothing to reap, nothing unread.
      expect(reapLeftWorkers(path.join(scratch, "none"))).toEqual({ killed: [], kept: [], unread: false });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it("PR #293 r4–r6: the worker is told the server's pid; its owner file records pid, start time and its token (the last argument) — or it does not start", async () => {
    expect(liveWorkerOptions(FAKE_ENV, "/tmp/live-1").env[LIVE_PARENT_ENV]).toBe(String(process.pid));
    const f = fakeChild();
    const dir = workerDir();
    let spawned: { command: string; args: string[] } | undefined;
    const w = sandboxedLiveWorker({
      read: okRead,
      spawn: (o) => {
        spawned = o;
        return f.child;
      },
      kill: () => undefined,
      readyMs: 50,
    })({ env: FAKE_ENV, gen: 1, dir, warm: path.join(dir, "in", "warm.wav") });
    void w.start();
    await until(() => fs.existsSync(path.join(dir, "owner.json")));
    const owner = JSON.parse(fs.readFileSync(path.join(dir, "owner.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(owner).toMatchObject({ pid: 999_999_999, started: "Sun Dec  6 21:00:00 2026" });
    expect(owner.token).toMatch(/^[0-9a-f]{32}$/);
    expect(spawned!.args.at(-1)).toBe(`${LIVE_TOKEN_ARG}${String(owner.token)}`);
    expect(fs.statSync(path.join(dir, "owner.json")).mode & 0o777).toBe(0o600);
    // Outside its only write (`py/`).
    expect(liveWorkerOptions(FAKE_ENV, dir).write).toEqual([workFolders(dir).py]);
    // Its start time cannot be read, or the file cannot be written: not started (and stopped).
    for (const bad of [
      { read: () => "unknown" as const, dir: workerDir() },
      { read: okRead, dir: "/nonexistent/x" },
    ]) {
      const g = fakeChild();
      const kills: number[] = [];
      const w2 = sandboxedLiveWorker({
        read: bad.read,
        spawn: () => g.child,
        kill: () => {
          kills.push(1);
          setImmediate(g.die);
        },
      })({ env: FAKE_ENV, gen: 2, dir: bad.dir, warm: "/x/w.wav" });
      expect(await w2.start()).toBe(false);
      expect(kills).toHaveLength(1);
    }
  });

  it("PR #293 r6: the answers' pipe ending (the process still there) ends a request and a warm-up at once, and stops the worker", async () => {
    // A request waiting.
    const f = fakeChild();
    const kills: number[] = [];
    const make = sandboxedLiveWorker({
      read: okRead,
      spawn: () => f.child,
      kill: () => void kills.push(1),
      readyMs: 60_000,
    });
    const w = make({ env: FAKE_ENV, gen: 1, dir: workerDir(), warm: "/x/w.wav" });
    const s = w.start();
    await until(() => f.lines.length === 1);
    f.answer({ ready: true });
    await s;
    const a = w.request("/x.wav", "ko", 60_000);
    await until(() => f.lines.length === 2);
    (f.child.stdio[3] as PassThrough).end();
    expect(await a).toEqual({ ok: false, code: "exit" });
    expect(kills.length).toBeGreaterThanOrEqual(1);
    // A warm-up waiting.
    const g = fakeChild();
    const gk: number[] = [];
    const w2 = sandboxedLiveWorker({
      read: okRead,
      spawn: () => g.child,
      kill: () => void gk.push(1),
      readyMs: 60_000,
    })({
      env: FAKE_ENV,
      gen: 2,
      dir: workerDir(),
      warm: "/x/w.wav",
    });
    const began = Date.now();
    const s2 = w2.start();
    await until(() => g.lines.length === 1);
    (g.child.stdio[3] as PassThrough).destroy(new Error("EPIPE"));
    expect(await s2).toBe(false);
    expect(Date.now() - began).toBeLessThan(1000);
    expect(gk.length).toBeGreaterThanOrEqual(1);
  });

  it("live.py: its parent watch starts before anything else; `main` runs only as the program", () => {
    const src = fs.readFileSync(LIVE_ENTRY, "utf8");
    expect(src).toMatch(/def main\(\):\n {4}start_watch\(\)/);
    expect(src).toMatch(/if __name__ == "__main__":\n {4}main\(\)/);
    expect(src).toContain("os._exit");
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
