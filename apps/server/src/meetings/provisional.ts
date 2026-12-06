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
 * A frame has speech when all three hold (PR #293 r2: one rule, deterministic):
 * - **level** at least `GUARD_ABS_DB`;
 * - **voiced**: its zero-crossing rate (mean removed) at most `GUARD_MAX_ZCR` — white or hissing noise crosses zero about
 *   every other sample (≈0.5), a voice's vowels a few times per period (≈0.02–0.1, still ≈0.05 under noise 15 dB
 *   below it). So noise of any length and level, between silences too, is not speech;
 * - **modulated**: `GUARD_REL_DB` above a quieter frame on each side within `GUARD_SIDE_FRAMES` (600 ms) — speech rises
 *   and falls by the syllable, a steady low hum does not. A frame without its right side yet (the newest 600 ms) waits
 *   a tick.
 * Chosen by the synthetic tests (meetings-provisional.test.ts): silence or a quiet room × noise of 0.3–5 s × −55/−45/−35
 * dBFS is never sent; quiet syllables (−45 dBFS), speech over −35 dBFS noise and a short last word are.
 */
const GUARD_ABS_DB = -50;
const GUARD_MAX_ZCR = 0.25;
const GUARD_REL_DB = 12;
const GUARD_SIDE_FRAMES = 30;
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

/** Each 20 ms frame's level (dBFS) and zero-crossing rate (its mean removed), a last short frame included. */
export function frameFeatures(pcm: Buffer): { db: number; zcr: number }[] {
  const n = pcm.length >> 1;
  const out: { db: number; zcr: number }[] = [];
  for (let at = 0; at < n; at += GUARD_FRAME) {
    const end = Math.min(n, at + GUARD_FRAME);
    let mean = 0;
    for (let i = at; i < end; i++) mean += pcm.readInt16LE(i * 2);
    mean /= Math.max(1, end - at);
    let sum = 0;
    let crossings = 0;
    let prev = 0;
    for (let i = at; i < end; i++) {
      const v = pcm.readInt16LE(i * 2) - mean;
      sum += v * v;
      if (i > at && v < 0 !== prev < 0) crossings++;
      prev = v;
    }
    const rms = Math.sqrt(sum / Math.max(1, end - at));
    out.push({
      db: rms > 0 ? 20 * Math.log10(rms / 32768) : -120,
      zcr: end - at > 1 ? crossings / (end - at - 1) : 0,
    });
  }
  return out;
}

/** Where the speech of this PCM is (P3): how much, where it last ends, and how much of it to send. */
export function speechIn(pcm: Buffer): Speech {
  const f = frameFeatures(pcm);
  const n = pcm.length >> 1;
  let voiced = 0;
  let lastVoiced = 0;
  const dip = (i: number, from: number, to: number) => {
    for (let j = Math.max(0, from); j < Math.min(f.length, to); j++)
      if (f[j]!.db <= f[i]!.db - GUARD_REL_DB) return true;
    return false;
  };
  for (const [i, x] of f.entries()) {
    if (x.db < GUARD_ABS_DB || x.zcr > GUARD_MAX_ZCR) continue;
    if (!dip(i, i - GUARD_SIDE_FRAMES, i) || !dip(i, i + 1, i + 1 + GUARD_SIDE_FRAMES)) continue;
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

// ---- the timeline: one coordinate, the tab's sample stream (PR #293 r2) ----

/**
 * Every place the provisional lines deal with is a place in the tab's one continuous sample stream (`at`: 16 kHz
 * samples since its tap began, across every piece — the frames' `x-live-at`). A piece's own coordinates map onto it by
 * where the piece starts in the stream (`at - sample` of its frames). PCM, lines and what confirmed commits covered are
 * all `[from, to)` in it; the rules below are the only ones.
 */
export type Span = { from: number; to: number };

/** Two spans share at least one sample. */
export const overlaps = (a: Span, b: Span): boolean => a.from < b.to && b.from < a.to;

/** `s` less every span of `cut`: what is left of it, in order (empty spans dropped). */
export function subtract(s: Span, cut: readonly Span[]): Span[] {
  let parts: Span[] = s.to > s.from ? [s] : [];
  for (const c of cut)
    parts = parts.flatMap((p) =>
      !overlaps(p, c)
        ? [p]
        : [
            ...(p.from < c.from ? [{ from: p.from, to: c.from }] : []),
            ...(c.to < p.to ? [{ from: c.to, to: p.to }] : []),
          ],
    );
  return parts;
}

/** One provisional line: where it starts and ends in the stream. */
export type LiveLine = Span & { text: string };

/**
 * Lines after a commit (Q4, PR #293 r2): every line that shares a sample with what was confirmed goes (a line across a
 * commit's edge too — the part left is made again from the PCM kept); `remake` when one of them ran past it.
 */
export function linesAfterCommit(
  lines: readonly LiveLine[],
  covered: readonly Span[],
): { lines: LiveLine[]; remake: boolean } {
  let remake = false;
  const kept = lines.filter((l) => {
    if (!covered.some((c) => overlaps(l, c))) return true;
    if (subtract(l, covered).length) remake = true;
    return false;
  });
  return { lines: kept, remake };
}

/**
 * Where a call's window starts (P2, PR #293 r2): the newest `windowMs` of the run `[runFrom, runTo)`; when that start
 * falls inside a line or between lines, it moves to the first line edge (a start or an end) at or after it — unless that
 * leaves less than `minTailMs`. Lines ending at or before the window's start stay; every other line is the window's.
 */
export function windowStart(runFrom: number, runTo: number, lines: readonly LiveLine[]): number {
  const natural = Math.max(runFrom, runTo - LIVE.windowMs * SAMPLES_PER_MS);
  if (natural === runFrom) return runFrom;
  const edges = lines.flatMap((l) => [l.from, l.to]).filter((e) => e >= natural && e < runTo);
  const edge = edges.length ? Math.min(...edges) : natural;
  return runTo - edge >= LIVE.minTailMs * SAMPLES_PER_MS ? edge : natural;
}

/** Lines after a call's answer for the window from `from` (PR #293 r2): those ending at or before it, then the new ones. */
export function linesAfterAnswer(
  lines: readonly LiveLine[],
  from: number,
  fresh: readonly LiveLine[],
): LiveLine[] {
  return [...lines.filter((l) => l.to <= from), ...fresh];
}

/**
 * The meeting's time of a place in the stream (Q1, PR #293 r2): its piece is the last one starting at or before it;
 * placed from the nearest piece at or before that one whose decoded start is known (`offsetMs` — exact once a piece is
 * decoded), else from the first piece seen (piece `s` begins at `(s - 1) · pieceMs`). The stream's own distance is
 * kept, so a hole in what came (lost frames) never pulls later lines earlier.
 */
export function placeAt(
  at: number,
  starts: ReadonlyMap<number, number>,
  decoded: ReadonlyMap<number, number>,
  pieceMs: number,
): number {
  const known = [...starts.entries()].sort((a, b) => a[0] - b[0]);
  if (!known.length) return Math.round(at / SAMPLES_PER_MS);
  let seq = known[0]![0];
  for (const [s, from] of known) if (from <= at) seq = s;
  let ref: [number, number] | undefined;
  for (const [s, from] of known) if (s <= seq && decoded.has(s)) ref = [from, decoded.get(s)!];
  ref ??= [known[0]![1], (known[0]![0] - 1) * pieceMs];
  return Math.round(ref[1] + (at - ref[0]) / SAMPLES_PER_MS);
}

/** What one call sends and how its answer maps back (copied when it was planned). */
export type LivePlan = {
  gen: number;
  /** The window's start and its (cut) input's end, in the stream. */
  from: number;
  to: number;
  /** The input (16 kHz mono s16) and its length. */
  pcm: Buffer;
  inputMs: number;
  /** The held sound's end, and where the input's last speech ends (in the stream). */
  rawEnd: number;
  voicedEnd: number;
};

export type FrameResult =
  | { ok: true; kept: number; gap: boolean }
  /** It overlaps what came before without being a repeat of it (review Q3: `[sample, sample + n)` checked whole). */
  | { ok: false; code: "meeting_live_order" };

/** What a confirmed commit covered (Q4), in its piece's samples: `[from, to)` of piece `seq` — never open-ended. */
export type LiveRange = { seq: number; from: number; to: number };

/**
 * One meeting's live tail (in memory only), in the stream's coordinates: where each piece starts, its PCM since what was
 * confirmed — one contiguous run (a hole starts it again) — its provisional lines, the spans confirmed (applied to what
 * is held and to what comes later; a piece's commit waits for its start to be known), the last call, and its worker
 * failures (they last as long as the meeting's lines).
 */
export class LiveTail {
  /** Raised by a gap, the buffer's front cut, an uncertain boundary and a discard: a call planned before is void. */
  gen = 0;
  /** Gaps seen (a frame after a hole, the buffer cut at its front, an uncertain boundary). */
  gaps = 0;
  /** When the last frame came (the service's clock). */
  lastFrameAt = 0;
  /** The provisional lines, in order. */
  lines: LiveLine[] = [];
  /** The worker's failures in a row while this meeting's lines are made, and when the next try may run. */
  failures = 0;
  retryAt = 0;
  /** Where each piece starts in the stream (from its frames). */
  readonly starts = new Map<number, number>();
  private run: { from: number; pcm: Buffer[]; samples: number } | undefined;
  /** The last frame taken: its piece and the end of its samples there (order, the piece-due estimate), its stream end. */
  private last: { seq: number; sample: number; at: number } | undefined;
  /** Confirmed spans, and commits of pieces whose start is not known yet. */
  private covered: Span[] = [];
  private pending: LiveRange[] = [];
  /**
   * The last call: the held sound's end, and the end of the input it sent (its speech and the silence kept after it —
   * the last place processed); `remake`: one is due without new sound. Both in the stream: a front cut keeps them.
   */
  private calledRaw: number | undefined;
  private calledInput: number | undefined;
  private remake = false;

  constructor(private readonly maxSamples = LIVE.bufferMs * SAMPLES_PER_MS) {}

  bytes(): number {
    return (this.run?.samples ?? 0) * 2;
  }

  /** Any frame came (a tail made for a meeting with no sound yet, or only by a commit, has none). */
  heard(): boolean {
    return this.last !== undefined;
  }

  /** Milliseconds until the piece being recorded is due (from the newest frame's place and its arrival), or undefined. */
  dueInMs(now: number, pieceMs: number): number | undefined {
    if (!this.last) return undefined;
    return pieceMs - (this.last.sample / SAMPLES_PER_MS + Math.max(0, now - this.lastFrameAt));
  }

  /** A hole or an uncertain stretch: what is held goes (lines stay until confirmed), a call planned on it is void. */
  private restart(): void {
    this.run = undefined;
    this.gen++;
    this.gaps++;
  }

  /** The held run less the confirmed spans (only its newest contiguous part stays). */
  private trimRun(): void {
    const r = this.run;
    if (!r) return;
    const pcm = Buffer.concat(r.pcm);
    const left = subtract({ from: r.from, to: r.from + r.samples }, this.covered);
    const lastPart = left.at(-1);
    if (!lastPart) {
      this.run = undefined;
      return;
    }
    if (lastPart.from === r.from && lastPart.to === r.from + r.samples) return;
    const part = pcm.subarray((lastPart.from - r.from) * 2, (lastPart.to - r.from) * 2);
    this.run = { from: lastPart.from, pcm: [part], samples: lastPart.to - lastPart.from };
  }

  /** Commits waiting for their piece's start, placed now that it is known. */
  private placePending(): Span[] {
    const now: Span[] = [];
    this.pending = this.pending.filter((r) => {
      const s = this.starts.get(r.seq);
      if (s === undefined) return true;
      now.push({ from: s + r.from, to: s + r.to });
      return false;
    });
    return now;
  }

  /** Spans newly confirmed: kept, cut from the run, and the lines sharing a sample with them gone. */
  private cover(spans: readonly Span[]): void {
    const real = spans.filter((s) => s.to > s.from);
    if (!real.length) return;
    this.covered.push(...real);
    this.trimRun();
    const r = linesAfterCommit(this.lines, real);
    this.lines = r.lines;
    if (r.remake) this.remake = true;
  }

  /**
   * A frame (Q3, PR #293 r1–r2): `pcm` at `[sample, sample + n)` of piece `seq`, `at` its first sample in the stream;
   * `reset`: the tab says a piece boundary it noted late makes what it sent since that piece's start uncertain. A
   * repeat of what came is taken as nothing; one overlapping the last frame is refused. A frame that does not continue
   * the stream exactly, or whose piece start disagrees with the one known, or `reset`, starts the run again (what was
   * held and a call planned on it are void; with `reset`, lines from that piece's start on go too). What was confirmed
   * is cut from it. The run keeps its newest `maxSamples`: its front cut voids a planned call, not the last call's place.
   */
  frame(seq: number, sample: number, at: number, pcm: Buffer, now: number, reset = false): FrameResult {
    const n = pcm.length >> 1;
    const end = sample + n;
    const l = this.last;
    if (l) {
      if (seq < l.seq || (seq === l.seq && end <= l.sample) || at + n <= l.at)
        return { ok: true, kept: 0, gap: false };
      if ((seq === l.seq && sample < l.sample) || at < l.at) return { ok: false, code: "meeting_live_order" };
    }
    const start = at - sample;
    const known = this.starts.get(seq);
    let gap = (l !== undefined && at !== l.at) || reset || (known !== undefined && known !== start);
    this.starts.set(seq, start);
    if (gap) {
      this.restart();
      if (reset || (known !== undefined && known !== start))
        this.lines = this.lines.filter((x) => x.to <= Math.min(start, known ?? start));
    }
    this.last = { seq, sample: end, at: at + n };
    this.lastFrameAt = now;
    this.cover(this.placePending());
    let kept = 0;
    const left = subtract({ from: at, to: at + n }, this.covered);
    for (const p of left) {
      const part = Buffer.from(pcm.subarray((p.from - at) * 2, (p.to - at) * 2));
      if (this.run && this.run.from + this.run.samples === p.from) {
        this.run.pcm.push(part);
        this.run.samples += p.to - p.from;
      } else this.run = { from: p.from, pcm: [part], samples: p.to - p.from };
      kept += p.to - p.from;
    }
    // The newest `maxSamples` only: the front goes, and with it any call planned on it (Q4 — a gap; PR #293 r2: the last
    // call's place stays, so silence after it never sends the same speech again).
    const r = this.run;
    if (r && r.samples > this.maxSamples) {
      const cut = r.samples - this.maxSamples;
      const pcmAll = Buffer.concat(r.pcm).subarray(cut * 2);
      this.run = { from: r.from + cut, pcm: [pcmAll], samples: this.maxSamples };
      this.gen++;
      this.gaps++;
      gap = true;
    }
    return { ok: true, kept, gap };
  }

  /**
   * A confirmed commit stored (Q4, PR #293 r1–r2): exactly the samples its input held, of each piece — placed in the
   * stream now, or once that piece's first frame says where it starts. Lines sharing a sample with it go (one that ran
   * past it is made again from the PCM kept: the next call may run without new sound).
   */
  commit(ranges: readonly LiveRange[]): void {
    this.pending.push(...ranges.filter((r) => r.to > r.from));
    this.cover(this.placePending());
  }

  /**
   * The next call, if one is due (P2, P3, PR #293 r1–r2): a run of at least `minTailMs`; its window from `windowStart`;
   * speech in it (`speechIn`) — none: no call; the input cut after its last speech; and — unless a line across a commit
   * is to be made again — at least `minNewMs` of sound received since the last call and speech ending after the input it
   * sent. Undefined otherwise.
   */
  plan(): LivePlan | undefined {
    const r = this.run;
    if (!r || r.samples < LIVE.minTailMs * SAMPLES_PER_MS) return undefined;
    const runTo = r.from + r.samples;
    if (
      !this.remake &&
      this.calledRaw !== undefined &&
      runTo - Math.max(this.calledRaw, r.from) < LIVE.minNewMs * SAMPLES_PER_MS
    )
      return undefined;
    const from = windowStart(r.from, runTo, this.lines);
    const window = Buffer.concat(r.pcm).subarray((from - r.from) * 2);
    const sp = speechIn(window);
    if (sp.voicedMs < GUARD_MIN_VOICED_MS) return undefined;
    const voicedEnd = from + sp.lastVoiced;
    if (!this.remake && this.calledInput !== undefined && voicedEnd <= this.calledInput) return undefined;
    return {
      gen: this.gen,
      from,
      to: from + sp.keep,
      pcm: Buffer.from(window.subarray(0, sp.keep * 2)),
      inputMs: sp.keep / SAMPLES_PER_MS,
      rawEnd: runTo,
      voicedEnd,
    };
  }

  /**
   * A call's answer (once the service checked it may still be shown): false when a gap, an uncertain boundary or a
   * discard came meanwhile (`gen`). Its lines (in the stream) replace every line not ending before its window; any sharing
   * a sample with what was confirmed meanwhile is left out.
   */
  apply(plan: LivePlan, segments: readonly RawSegment[]): boolean {
    if (plan.gen !== this.gen) return false;
    const fresh: LiveLine[] = [];
    for (const s of keptSegments(segments, plan.inputMs)) {
      const line = {
        from: plan.from + Math.round(s.start * RATE),
        to: plan.from + Math.max(Math.round(s.start * RATE) + 1, Math.round(s.end * RATE)),
        text: s.text,
      };
      if (this.covered.some((c) => overlaps(line, c))) continue;
      fresh.push(line);
    }
    this.lines = linesAfterAnswer(this.lines, plan.from, fresh);
    this.calledRaw = Math.max(this.calledRaw ?? 0, plan.rawEnd);
    this.calledInput = Math.max(this.calledInput ?? 0, plan.to);
    this.remake = false;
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
  /** More than was taken was used: charged too (it may go below zero — the next ones wait for it). */
  charge(n: number): void {
    this.tokens -= n;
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

  /** The frame ended (taken, refused, cut off): its concurrency and memory back; its byte rate keeps what it consumed. */
  release(ticket: LiveTicket, used: number): void {
    if (ticket.released) return;
    ticket.released = true;
    this.open.delete(ticket);
    const n = (this.busy.get(ticket.meetingId) ?? 1) - 1;
    if (n > 0) this.busy.set(ticket.meetingId, n);
    else this.busy.delete(ticket.meetingId);
    this.reservedBytes -= ticket.reserved;
    // The bytes it consumed stay counted (a refused body too — PR #293 r1): the unused part back, any excess charged.
    const b = this.buckets.get(ticket.key)?.bytes;
    if (used <= ticket.reserved) b?.give(ticket.reserved - used);
    else b?.charge(used - ticket.reserved);
  }

  /** Every frame being received is stopped (the service closing, the switch off — review r1). */
  abortAll(): void {
    for (const t of this.open) t.abort.abort();
    this.buckets.clear();
  }

  /** A meeting's frames being received are stopped (a discard), its buckets forgotten. */
  abort(meetingId: string): void {
    for (const t of this.open) if (t.meetingId === meetingId) t.abort.abort();
    for (const key of [...this.buckets.keys()]) if (key.startsWith(`${meetingId}/`)) this.buckets.delete(key);
  }
}
