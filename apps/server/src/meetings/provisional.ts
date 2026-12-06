import { MEETING_LIMITS, MEETING_LIVE } from "@agentlee/shared";

/**
 * 회의록 모드's provisional lines (#286): the pure parts — no process, no file, no database. The tab's live PCM is kept
 * per meeting in **piece-relative** coordinates (the recorder's piece number and the sample inside it, review Q1): a
 * confirmed commit names exactly what it covered in those terms (a piece up to its cut, a tail to its end — Q4), so
 * nothing depends on a piece's decoded length or a clock. Nothing here is stored or logged; the words live in memory
 * only and are shown only.
 */

export const LIVE = {
  /** The scheduler's tick: a provisional call is tried this often, never queued (확정 사항 1). */
  tickMs: 2000,
  /** One call's budget (① §6): past it the worker is stopped and started again — the deadline to begin cancelling. */
  budgetMs: 1500,
  /** The worker's start and warm-up (its `ready`), apart from the budget (review Q2: ① measured 2.86 s, 6.85 s once). */
  readyMs: 30_000,
  /** A call needs this much tail, and this much new sound since the last call (① §6). */
  minTailMs: 2000,
  minNewMs: 1000,
  /** One call transcribes at most this much; earlier provisional lines stay as they were. */
  windowMs: 28_000,
  /** No call when the next piece is due this soon (① §6: the confirmed path is never delayed by one). */
  protectMs: 1500,
  /** Buffered PCM per meeting at most (P4); the oldest goes first (a gap — Q4). */
  bufferMs: 60_000,
  /** Requests per second and bytes per second of one meeting's session (P4: twice real time), and their bursts. */
  requestsPerSecond: 4,
  requestBurst: 4,
  bytesPerSecond: 2 * MEETING_LIVE.rate * 2,
  byteBurst: 4 * MEETING_LIVE.rate * 2,
  /** Frames being received at once: one per meeting, two on the server. */
  concurrentPerMeeting: 1,
  concurrentServer: 2,
  /** Memory of every live buffer and every frame being received, on the whole server. */
  memoryBytes: 4 * 1024 * 1024,
  /** A frame's body must arrive within this. */
  bodyMs: 10_000,
  /** Consecutive failures (a failed start, a call past its budget, a worker gone) before a meeting's lines are off. */
  maxFailures: 5,
  /** Restart backoff: 2 → 4 → 8 → … → 60 s. */
  backoffMs: (failures: number) => Math.min(60_000, 2000 * 2 ** Math.max(0, failures - 1)),
  /** The resident worker's memory at most (a candidate value until measured in production — review Q5). */
  workerRssBytes: 3.5 * 1024 ** 3,
  /** One answer line from the worker at most (bytes). */
  lineBytes: 256 * 1024,
  /** A stopped worker's exit is waited for this long at most (then the slot is released all the same, logged). */
  exitMs: 5000,
} as const;

const RATE = MEETING_LIVE.rate;
const SAMPLES_PER_MS = RATE / 1000;
/** The samples a piece may hold at most (its nominal length and the decoder's slack, P5). */
export const PIECE_SAMPLES_MAX = (MEETING_LIMITS.pieceSeconds + MEETING_LIMITS.pieceSlackSeconds) * RATE;

// ---- the hallucination guard (P3, review Q9) ----

/** 20 ms frames. */
const GUARD_FRAME = 320;
/**
 * A frame has speech when its level is at least `GUARD_ABS_DB` and at least `GUARD_REL_DB` above the tail's noise floor
 * (its 10th-percentile frame). Chosen by the synthetic tests (provisional.test.ts): steady noise at −55, −45 and −35
 * dBFS has no frame above its own floor + 12 dB, so it is never sent (① §5: every such tail came back as "감사합니다");
 * quiet speech (syllables at −45 dBFS between quiet gaps) clears both.
 */
const GUARD_ABS_DB = -50;
const GUARD_REL_DB = 12;
/** Less speech than this in a tail: no call. */
export const GUARD_MIN_VOICED_MS = 300;
/** Silence kept after the last speech; the rest is cut. */
export const GUARD_KEEP_SILENCE_MS = 500;
/** A segment starting this close to the (cut) input's end is dropped. */
export const GUARD_END_MS = 300;

export type Speech = {
  /** Milliseconds of frames with speech. */
  voicedMs: number;
  /** Samples up to the end of the last frame with speech (0: none). */
  lastVoiced: number;
  /** The input to send: up to the last speech and `GUARD_KEEP_SILENCE_MS` more (samples). */
  keep: number;
};

/** The level of each 20 ms frame (dBFS), a last short frame included. */
function frameLevels(pcm: Buffer): number[] {
  const n = pcm.length >> 1;
  const out: number[] = [];
  for (let at = 0; at < n; at += GUARD_FRAME) {
    const end = Math.min(n, at + GUARD_FRAME);
    let sum = 0;
    for (let i = at; i < end; i++) {
      const v = pcm.readInt16LE(i * 2);
      sum += v * v;
    }
    const rms = Math.sqrt(sum / Math.max(1, end - at));
    out.push(rms > 0 ? 20 * Math.log10(rms / 32768) : -120);
  }
  return out;
}

/** Where the speech of this PCM is (P3): how much, where it last ends, and how much of it to send. */
export function speechIn(pcm: Buffer): Speech {
  const levels = frameLevels(pcm);
  if (!levels.length) return { voicedMs: 0, lastVoiced: 0, keep: 0 };
  const sorted = [...levels].sort((a, b) => a - b);
  const floor = sorted[Math.floor((sorted.length - 1) * 0.1)]!;
  const limit = Math.max(GUARD_ABS_DB, floor + GUARD_REL_DB);
  let voiced = 0;
  let lastVoiced = 0;
  const n = pcm.length >> 1;
  for (const [i, db] of levels.entries()) {
    if (db < limit) continue;
    voiced += Math.min(GUARD_FRAME, n - i * GUARD_FRAME);
    lastVoiced = Math.min(n, (i + 1) * GUARD_FRAME);
  }
  const keep = lastVoiced ? Math.min(n, lastVoiced + GUARD_KEEP_SILENCE_MS * SAMPLES_PER_MS) : 0;
  return { voicedMs: voiced / SAMPLES_PER_MS, lastVoiced, keep };
}

export type RawSegment = { start: number; end: number; text: string };

/**
 * The worker's segments (seconds from the input's start) kept for display (P3, Q9): finite and in order, inside the
 * input, a non-empty text (cut to a segment's length), and none starting within `GUARD_END_MS` of the input's real end
 * (after the silence cut — Whisper's last words there are mostly invented).
 */
export function keptSegments(segments: readonly RawSegment[], inputMs: number): RawSegment[] {
  const out: RawSegment[] = [];
  const endS = inputMs / 1000;
  for (const s of segments) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start) continue;
    const text = s.text.trim().slice(0, MEETING_LIMITS.segmentChars);
    if (!text) continue;
    if (s.start >= endS - GUARD_END_MS / 1000) continue;
    out.push({ start: s.start, end: Math.min(s.end, endS), text });
  }
  return out;
}

// ---- the tail: piece-relative PCM and lines ----

/** A place in the recording: the piece and the sample inside it (`sample` may be `Infinity`: the piece's end). */
export type LivePos = { seq: number; sample: number };
export const cmpPos = (a: LivePos, b: LivePos): number =>
  a.seq !== b.seq ? a.seq - b.seq : a.sample === b.sample ? 0 : a.sample < b.sample ? -1 : 1;

/** One provisional line: where it starts (piece, sample) and its length in samples (it may run into the next piece). */
export type LiveLine = { seq: number; start: number; samples: number; text: string };

/** What one call sends and how its answer maps back (copied when it was planned). */
export type LivePlan = {
  gen: number;
  /** Where the window starts and where its (cut) input ends. */
  from: LivePos;
  to: LivePos;
  /** The window's pieces in order: `samples` of piece `seq` from `sample` on. */
  parts: { seq: number; sample: number; samples: number }[];
  /** The input (16 kHz mono s16) and its length. */
  pcm: Buffer;
  inputMs: number;
};

export type FrameResult =
  | { ok: true; kept: number; gap: boolean }
  /** It overlaps what came before without being a repeat of it (review Q3: `[sample, sample + n)` checked whole). */
  | { ok: false; code: "meeting_live_order" };

/**
 * One meeting's live tail (in memory only): its PCM since the last confirmed commit (one contiguous run — a gap starts
 * it again), its provisional lines, and what the scheduler needs (the last frame, the end of the last call).
 */
export class LiveTail {
  /** Raised by a gap, the buffer's front cut, and a discard: a call planned before answers into nothing (Q4). */
  gen = 0;
  /** Gaps seen (a frame after a hole, the buffer cut at its front). */
  gaps = 0;
  /** When the last frame came (the service's clock). */
  lastFrameAt = 0;
  /** The provisional lines, in order. */
  lines: LiveLine[] = [];
  private chunks: { seq: number; sample: number; pcm: Buffer }[] = [];
  /** The end of the last frame taken (the order check). */
  private last: LivePos | undefined;
  /** Everything before this is confirmed (a commit's end — Q4). */
  private mark: LivePos = { seq: 0, sample: 0 };
  /** Where the last call's input ended (only newer sound is a reason for another). */
  private called: LivePos | undefined;
  /** Each piece's furthest sample seen (its provisional length, for placing later pieces before it is decoded). */
  readonly lengths = new Map<number, number>();

  constructor(private readonly maxSamples = LIVE.bufferMs * SAMPLES_PER_MS) {}

  /** Bytes of PCM held. */
  bytes(): number {
    return this.chunks.reduce((n, c) => n + c.pcm.length, 0);
  }

  /** The newest frame's end (the order check and the piece-due estimate). */
  lastPos(): LivePos | undefined {
    return this.last;
  }

  /** Milliseconds until the piece being recorded is due (from the newest frame's place and its arrival), or undefined. */
  dueInMs(now: number, pieceMs: number): number | undefined {
    if (!this.last) return undefined;
    return pieceMs - (this.last.sample / SAMPLES_PER_MS + Math.max(0, now - this.lastFrameAt));
  }

  /** A hole: everything held goes (its lines stay until confirmed), the next call starts afresh. */
  private gap(): void {
    this.chunks = [];
    this.called = undefined;
    this.gen++;
    this.gaps++;
  }

  /**
   * A frame of `pcm` at `[sample, sample + n)` of piece `seq` (Q3): a repeat of what came (wholly before the last
   * frame's end, or of an earlier piece) is taken as nothing; one overlapping the last frame is refused; one after a
   * hole marks a gap. What is confirmed already is cut from it. The buffer keeps its newest `maxSamples`.
   */
  frame(seq: number, sample: number, pcm: Buffer, now: number): FrameResult {
    const n = pcm.length >> 1;
    const end = sample + n;
    let gap = false;
    if (this.last) {
      if (seq < this.last.seq || (seq === this.last.seq && end <= this.last.sample))
        return { ok: true, kept: 0, gap: false };
      if (seq === this.last.seq && sample < this.last.sample)
        return { ok: false, code: "meeting_live_order" };
      const next =
        seq === this.last.seq ? sample === this.last.sample : seq === this.last.seq + 1 && sample === 0;
      if (!next) gap = true;
    }
    if (gap) this.gap();
    this.last = { seq, sample: end };
    this.lastFrameAt = now;
    this.lengths.set(seq, Math.max(this.lengths.get(seq) ?? 0, end));
    // Confirmed already: cut (a frame that came after its piece's commit).
    let from = sample;
    if (seq < this.mark.seq) from = end;
    else if (seq === this.mark.seq) from = Math.max(sample, Math.min(end, this.mark.sample));
    if (from >= end) return { ok: true, kept: 0, gap };
    this.chunks.push({ seq, sample: from, pcm: Buffer.from(pcm.subarray((from - sample) * 2)) });
    // The newest `maxSamples` only: the front goes, and with it any call planned on it (a gap — Q4).
    let total = this.bytes() >> 1;
    if (total > this.maxSamples) {
      while (total > this.maxSamples && this.chunks.length) {
        const c = this.chunks[0]!;
        const cut = Math.min(c.pcm.length >> 1, total - this.maxSamples);
        if (cut === c.pcm.length >> 1) this.chunks.shift();
        else this.chunks[0] = { seq: c.seq, sample: c.sample + cut, pcm: c.pcm.subarray(cut * 2) };
        total -= cut;
      }
      this.called = undefined;
      this.gen++;
      this.gaps++;
      gap = true;
    }
    return { ok: true, kept: end - from, gap };
  }

  /**
   * A confirmed commit (Q4: only what it covered, only once it was stored): everything of earlier pieces, and piece
   * `seq` up to `toSample` (`Infinity`: all of it). Its PCM goes; lines starting inside it go too — a line that ran past
   * its end is made again from the sound left (the next call may run without new sound).
   */
  commit(seq: number, toSample: number): void {
    const to = { seq, sample: toSample };
    if (cmpPos(to, this.mark) <= 0) return;
    this.mark = to;
    const kept: typeof this.chunks = [];
    for (const c of this.chunks) {
      const n = c.pcm.length >> 1;
      if (c.seq < seq) continue;
      if (c.seq > seq) kept.push(c);
      else if (c.sample + n > toSample) {
        const cut = Math.max(0, toSample - c.sample);
        kept.push({ seq: c.seq, sample: c.sample + cut, pcm: c.pcm.subarray(cut * 2) });
      }
    }
    this.chunks = kept;
    let crossed = false;
    this.lines = this.lines.filter((l) => {
      if (cmpPos({ seq: l.seq, sample: l.start }, to) >= 0) return true;
      // It ran past the commit's end: made again from what is left (an earlier piece's line past its piece's end and
      // past `toSample` of this one too).
      const into =
        l.seq === seq
          ? l.start + l.samples
          : l.seq === seq - 1
            ? l.start + l.samples - (this.lengths.get(l.seq) ?? Infinity)
            : -Infinity;
      if (into > toSample) crossed = true;
      return false;
    });
    if (crossed) this.called = undefined;
  }

  /** The held PCM as one buffer, with where each of its samples is. */
  private run(): { pcm: Buffer; parts: LivePlan["parts"] } {
    const parts: LivePlan["parts"] = [];
    for (const c of this.chunks) {
      const n = c.pcm.length >> 1;
      const p = parts.at(-1);
      if (p && p.seq === c.seq && p.sample + p.samples === c.sample) p.samples += n;
      else parts.push({ seq: c.seq, sample: c.sample, samples: n });
    }
    return { pcm: Buffer.concat(this.chunks.map((c) => c.pcm)), parts };
  }

  /** The place of sample `i` of the run (`parts` in order). */
  private static at(parts: LivePlan["parts"], i: number): LivePos {
    let left = i;
    for (const p of parts) {
      if (left < p.samples) return { seq: p.seq, sample: p.sample + left };
      left -= p.samples;
    }
    const p = parts.at(-1);
    return p ? { seq: p.seq, sample: p.sample + p.samples + left } : { seq: 0, sample: 0 };
  }

  /** Index in the run of a place inside it (undefined when it is before it). */
  private static index(parts: LivePlan["parts"], pos: LivePos): number | undefined {
    let base = 0;
    for (const p of parts) {
      if (pos.seq === p.seq && pos.sample >= p.sample && pos.sample <= p.sample + p.samples)
        return base + (pos.sample - p.sample);
      base += p.samples;
    }
    const first = parts[0];
    if (!first || cmpPos(pos, { seq: first.seq, sample: first.sample }) < 0) return undefined;
    return base;
  }

  /**
   * The next call, if one is due (P2, P3): a tail of at least `minTailMs`; its window the newest `windowMs` (begun where
   * a line begins, so the line before it stays whole); speech in it (`speechIn`) — none: no call; the input cut after
   * its last speech; and at least `minNewMs` of it past where the last call's input ended. Undefined otherwise.
   */
  plan(): LivePlan | undefined {
    const { pcm, parts } = this.run();
    const total = pcm.length >> 1;
    if (total < LIVE.minTailMs * SAMPLES_PER_MS) return undefined;
    let from = Math.max(0, total - LIVE.windowMs * SAMPLES_PER_MS);
    if (from > 0) {
      // The first line starting at or after the window's natural start, unless that leaves too little.
      for (const l of this.lines) {
        const i = LiveTail.index(parts, { seq: l.seq, sample: l.start });
        if (i === undefined || i < from) continue;
        if (total - i >= LIVE.minTailMs * SAMPLES_PER_MS) from = i;
        break;
      }
    }
    const window = pcm.subarray(from * 2);
    const sp = speechIn(window);
    if (sp.voicedMs < GUARD_MIN_VOICED_MS) return undefined;
    const end = from + sp.keep;
    const toPos = LiveTail.at(parts, end);
    const calledAt = this.called ? LiveTail.index(parts, this.called) : undefined;
    const fresh = end - (calledAt ?? 0);
    if (fresh < LIVE.minNewMs * SAMPLES_PER_MS) return undefined;
    // The window's own parts (copied: the tail may change while the call runs).
    const wparts: LivePlan["parts"] = [];
    let skip = from;
    let left = sp.keep;
    for (const p of parts) {
      if (left <= 0) break;
      if (skip >= p.samples) {
        skip -= p.samples;
        continue;
      }
      const take = Math.min(p.samples - skip, left);
      wparts.push({ seq: p.seq, sample: p.sample + skip, samples: take });
      left -= take;
      skip = 0;
    }
    return {
      gen: this.gen,
      from: LiveTail.at(parts, from),
      to: toPos,
      parts: wparts,
      pcm: Buffer.from(window.subarray(0, sp.keep * 2)),
      inputMs: sp.keep / SAMPLES_PER_MS,
    };
  }

  /**
   * A call's answer (once the service checked it may still be shown): false when a gap or a discard came meanwhile
   * (`gen`). Its lines replace those starting inside its window (earlier ones stay), the ones inside what was confirmed
   * meanwhile left out; the end of its input is where the next call needs new sound from.
   */
  apply(plan: LivePlan, segments: readonly RawSegment[]): boolean {
    if (plan.gen !== this.gen) return false;
    const fresh: LiveLine[] = [];
    for (const s of keptSegments(segments, plan.inputMs)) {
      const pos = LiveTail.at(plan.parts, Math.round(s.start * RATE));
      if (cmpPos(pos, this.mark) < 0) continue;
      fresh.push({
        seq: pos.seq,
        start: pos.sample,
        samples: Math.max(1, Math.round((s.end - s.start) * RATE)),
        text: s.text,
      });
    }
    this.lines = [
      ...this.lines.filter((l) => cmpPos({ seq: l.seq, sample: l.start }, plan.from) < 0),
      ...fresh,
    ];
    if (!this.called || cmpPos(plan.to, this.called) > 0) this.called = plan.to;
    return true;
  }
}

// ---- receiving: the budgets (P4, review Q3) ----

/** A token bucket: `rate` per second, at most `burst`. */
class Bucket {
  private tokens: number;
  private at: number;
  constructor(
    private readonly rate: number,
    private readonly burst: number,
    now: number,
  ) {
    this.tokens = burst;
    this.at = now;
  }
  private fill(now: number): void {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = Math.max(this.at, now);
  }
  take(n: number, now: number): boolean {
    this.fill(now);
    if (this.tokens < n) return false;
    this.tokens -= n;
    return true;
  }
  give(n: number): void {
    this.tokens = Math.min(this.burst, this.tokens + n);
  }
}

export type LiveTicket = {
  readonly key: string;
  readonly meetingId: string;
  /** Bytes reserved for the body (memory and the byte rate). */
  readonly reserved: number;
  /** Stopped by a discard while its body was still coming. */
  readonly abort: AbortController;
  released: boolean;
};

export type Admit =
  | { ok: true; ticket: LiveTicket }
  | { ok: false; code: "meeting_live_rate" | "meeting_live_busy"; status: 429 | 503 };

/**
 * Every live frame's budgets, taken before its body is read and given back when it ends (Q3): requests and bytes per
 * meeting and session (token buckets), one frame at a time per meeting and two on the server, and the server's memory
 * for live sound (every buffer and every frame being received).
 */
export class LiveGate {
  private readonly buckets = new Map<string, { req: Bucket; bytes: Bucket }>();
  private readonly busy = new Map<string, number>();
  private readonly open = new Set<LiveTicket>();
  private reservedBytes = 0;

  constructor(
    private readonly now: () => number,
    private readonly buffered: () => number,
  ) {}

  /** Frames being received now (tests, logs). */
  inFlight(): number {
    return this.open.size;
  }

  admit(meetingId: string, session: string, reserve: number): Admit {
    const t = this.now();
    const key = `${meetingId}/${session}`;
    if ((this.busy.get(meetingId) ?? 0) >= LIVE.concurrentPerMeeting)
      return { ok: false, code: "meeting_live_rate", status: 429 };
    if (this.open.size >= LIVE.concurrentServer) return { ok: false, code: "meeting_live_busy", status: 503 };
    if (this.buffered() + this.reservedBytes + reserve > LIVE.memoryBytes)
      return { ok: false, code: "meeting_live_busy", status: 503 };
    let b = this.buckets.get(key);
    if (!b) {
      b = {
        req: new Bucket(LIVE.requestsPerSecond, LIVE.requestBurst, t),
        bytes: new Bucket(LIVE.bytesPerSecond, LIVE.byteBurst, t),
      };
      this.buckets.set(key, b);
    }
    if (!b.req.take(1, t)) return { ok: false, code: "meeting_live_rate", status: 429 };
    if (!b.bytes.take(reserve, t)) {
      b.req.give(1);
      return { ok: false, code: "meeting_live_rate", status: 429 };
    }
    const ticket: LiveTicket = {
      key,
      meetingId,
      reserved: reserve,
      abort: new AbortController(),
      released: false,
    };
    this.open.add(ticket);
    this.busy.set(meetingId, (this.busy.get(meetingId) ?? 0) + 1);
    this.reservedBytes += reserve;
    return { ok: true, ticket };
  }

  /** The frame ended (taken, refused, cut off): its reservations back — the bytes it did not use to its byte rate. */
  release(ticket: LiveTicket, used: number): void {
    if (ticket.released) return;
    ticket.released = true;
    this.open.delete(ticket);
    const n = (this.busy.get(ticket.meetingId) ?? 1) - 1;
    if (n > 0) this.busy.set(ticket.meetingId, n);
    else this.busy.delete(ticket.meetingId);
    this.reservedBytes -= ticket.reserved;
    this.buckets.get(ticket.key)?.bytes.give(Math.max(0, ticket.reserved - used));
  }

  /** A meeting's frames being received are stopped (a discard), its buckets forgotten. */
  abort(meetingId: string): void {
    for (const t of this.open) if (t.meetingId === meetingId) t.abort.abort();
    for (const key of [...this.buckets.keys()]) if (key.startsWith(`${meetingId}/`)) this.buckets.delete(key);
  }
}
