import { RATE } from "../../src/meetings/pcm.js";

/**
 * Synthetic sound for the speech check's tests (#286 P3, #282): 16 kHz mono, deterministic (seeded) — never a
 * recording, never played. Float samples until `s16`.
 */

/** Samples of this many milliseconds. */
export const ms = (n: number) => Math.round((n * RATE) / 1000);

/** A deterministic random source (mulberry32). */
export function rng(seed: number) {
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
export function noise(lenMs: number, db: number, seed = 1): Float64Array {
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
export function syllables(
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

export const silence = (lenMs: number) => new Float64Array(ms(lenMs));

export function mix(...parts: Float64Array[]): Float64Array {
  const n = Math.max(...parts.map((p) => p.length));
  const out = new Float64Array(n);
  for (const p of parts) for (let i = 0; i < p.length; i++) out[i]! += p[i]!;
  return out;
}

export function cat(...parts: Float64Array[]): Float64Array {
  const out = new Float64Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

export function s16(x: Float64Array): Buffer {
  const b = Buffer.alloc(x.length * 2);
  for (let i = 0; i < x.length; i++)
    b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i]!))), i * 2);
  return b;
}
