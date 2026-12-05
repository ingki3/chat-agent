import fs from "node:fs";

/**
 * 16 kHz mono 16-bit PCM — the one format the meeting worker handles after ffmpeg decoded a piece (#273). Pure
 * helpers: the WAV's samples, a WAV around samples, the silence cut, the clamp of Whisper's segment times.
 */
export const RATE = 16_000;
const BYTES_PER_MS = (RATE * 2) / 1000;

/** Bytes of PCM for this many milliseconds (whole samples). */
export const msBytes = (ms: number) => Math.max(0, Math.round(ms * (RATE / 1000))) * 2;
/** Milliseconds of this many PCM bytes. */
export const bytesMs = (bytes: number) => Math.round(bytes / BYTES_PER_MS);

/**
 * The samples of a 16 kHz mono s16 WAV (its `data` chunk; ffmpeg may put a LIST chunk before it). Undefined when the
 * file is not such a WAV. Read through a no-follow open.
 */
export function readWavPcm(file: string): Buffer | undefined {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let b: Buffer;
  try {
    b = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (b.length < 12 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE")
    return undefined;
  let p = 12;
  let fmtOk = false;
  while (p + 8 <= b.length) {
    const id = b.toString("latin1", p, p + 4);
    const len = b.readUInt32LE(p + 4);
    if (id === "fmt ") {
      if (p + 8 + 16 > b.length) return undefined;
      fmtOk =
        b.readUInt16LE(p + 10) === 1 && b.readUInt32LE(p + 12) === RATE && b.readUInt16LE(p + 22) === 16;
    } else if (id === "data") {
      if (!fmtOk) return undefined;
      const end = len === 0xffffffff || p + 8 + len > b.length ? b.length : p + 8 + len;
      const data = b.subarray(p + 8, end);
      return data.subarray(0, data.length - (data.length % 2));
    }
    p += 8 + len + (len & 1);
  }
  return undefined;
}

/**
 * The 44-byte header of a 16 kHz mono s16 WAV holding `bytes` of samples (#273 stage ④: the whole meeting's WAV is
 * written after it in blocks, never held whole).
 */
export function wavHeader(bytes: number): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "latin1");
  h.writeUInt32LE(36 + bytes, 4);
  h.write("WAVEfmt ", 8, "latin1");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "latin1");
  h.writeUInt32LE(bytes, 40);
  return h;
}

/** A 16 kHz mono s16 WAV of these samples. */
export function wavOf(pcm: Buffer): Buffer {
  return Buffer.concat([wavHeader(pcm.length), pcm]);
}

/**
 * Where to end a piece's transcribed unit (#273 stage ① measurement: boundary errors 9.3% → 5.4%): the middle of the
 * quietest `windowMs` inside the piece's last `lookMs`, searched in `stepMs` steps. The rest is carried into the next
 * piece's unit. Undefined when the piece is too short to cut (it is transcribed to its end).
 */
export function quietestCut(
  pcm: Buffer,
  o: { lookMs: number; windowMs: number; stepMs?: number },
): number | undefined {
  const step = o.stepMs ?? 50;
  const totalMs = bytesMs(pcm.length);
  if (totalMs < o.lookMs + o.windowMs) return undefined;
  const samples = pcm.length >> 1;
  // Prefix sums of the squared samples: every window's energy in constant time.
  const prefix = new Float64Array(samples + 1);
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * 2);
    prefix[i + 1] = prefix[i]! + v * v;
  }
  const at = (ms: number) => Math.min(samples, Math.max(0, Math.round(ms * (RATE / 1000))));
  let best: number | undefined;
  let bestE = Infinity;
  for (let t = totalMs - o.lookMs; t + o.windowMs <= totalMs; t += step) {
    const e = prefix[at(t + o.windowMs)]! - prefix[at(t)]!;
    // Strictly lower: of equal windows the earliest wins (a cut never lands in the last few ms by accident).
    if (e < bestE) {
      bestE = e;
      best = t + o.windowMs / 2;
    }
  }
  return best === undefined ? undefined : Math.round(best);
}

export type RawSegment = { start: number; end: number; text: string };

/**
 * Whisper's segments of one unit (seconds from its start) on the meeting's timeline (ms): a segment that starts at or
 * after the unit's end is dropped (Whisper invents times past the audio), one that runs past it is cut to it, empty
 * texts and empty spans go.
 */
export function placeSegments(
  segments: readonly RawSegment[],
  unitStartMs: number,
  unitMs: number,
): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = [];
  for (const s of segments) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
    const text = s.text.trim();
    if (!text) continue;
    const start = Math.max(0, Math.round(s.start * 1000));
    const end = Math.min(unitMs, Math.round(s.end * 1000));
    if (start >= unitMs || end <= start) continue;
    out.push({ start: unitStartMs + start, end: unitStartMs + end, text });
  }
  return out;
}
