import { deflateSync } from "node:zlib";
import { MEETING_LIMITS, MEETING_LIVE } from "@agentlee/shared";
import { bytesMs } from "./pcm.js";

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

// ---- the speech check (P3, review Q9) — the confirmed units' too (#282) ----

/** 20 ms frames. */
const GUARD_FRAME = 320;
/**
 * A frame has speech when all three hold (PR #293 r2: one rule, deterministic):
 * - **level** at least `GUARD_ABS_DB`;
 * - **voiced**: its zero-crossing rate (mean removed) at most `GUARD_MAX_ZCR` — white or hissing noise crosses zero about
 *   every other sample (≈0.5), a voice's vowels a few times per period (≈0.02–0.1, still ≈0.05 under noise 15 dB
 *   below it). So noise of any length and level, between silences too, is not speech;
 * - **modulated**: `GUARD_REL_DB` above a quieter frame on each side within `GUARD_SIDE_FRAMES` (600 ms) — speech rises
 *   and falls by the syllable, a steady low hum does not. A frame without its right side yet (the newest 600 ms of a
 *   provisional window) waits a tick. A confirmed unit (#282) is complete and waits for nothing: such a frame counts
 *   only when a quieter frame lies to its right inside the unit (its end is no quiet frame) — sound running to the
 *   unit's end is still sent whole while it stops less than `GUARD_KEEP_SILENCE_MS` after a frame that counted.
 * Chosen by the synthetic tests (meetings-provisional.test.ts, meetings-silence.test.ts): silence or a quiet room ×
 * white noise of 0.3–5 s × −55/−45/−35 dBFS is never sent; quiet syllables (−45 dBFS), speech over −35 dBFS noise and a
 * short last word are. One rule for both paths: `speechInput` — a confirmed unit is then looked at once more (#465).
 * - Provisional: **a saving only** (PR #293 replan RT5) — a low hum or a steady tone may pass and be sent; what is never
 *   shown is the output filter's (`hallucinated`).
 * - Confirmed (#282): what it finds is always sent, and there is no output filter (a said "감사합니다." stays); a low
 *   hum or a steady tone may still pass and be sent (best effort). Speech it misses — faint, or with no 12 dB dips
 *   because of the noise around it — is looked for by the speaker model in the rest of the unit (`restOf`,
 *   `withVoices`), which only ever lengthens what is sent.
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

/** Which 20 ms frames of this PCM have speech (the three conditions above). */
function speechFrames(pcm: Buffer): boolean[] {
  const f = frameFeatures(pcm);
  const dip = (i: number, from: number, to: number) => {
    for (let j = Math.max(0, from); j < Math.min(f.length, to); j++)
      if (f[j]!.db <= f[i]!.db - GUARD_REL_DB) return true;
    return false;
  };
  return f.map(
    (x, i) =>
      x.db >= GUARD_ABS_DB &&
      x.zcr <= GUARD_MAX_ZCR &&
      dip(i, i - GUARD_SIDE_FRAMES, i) &&
      dip(i, i + 1, i + 1 + GUARD_SIDE_FRAMES),
  );
}

/** Where the speech of this PCM is (P3): how much, where it last ends, and how much of it to send. */
export function speechIn(pcm: Buffer): Speech {
  const n = pcm.length >> 1;
  let voiced = 0;
  let lastVoiced = 0;
  for (const [i, x] of speechFrames(pcm).entries()) {
    if (!x) continue;
    voiced += Math.min(GUARD_FRAME, n - i * GUARD_FRAME);
    lastVoiced = Math.min(n, (i + 1) * GUARD_FRAME);
  }
  const keep = lastVoiced ? Math.min(n, lastVoiced + GUARD_KEEP_SILENCE_MS * SAMPLES_PER_MS) : 0;
  return { voicedMs: voiced / SAMPLES_PER_MS, lastVoiced, keep };
}

/**
 * The speech check's one rule, for a provisional call and a confirmed unit alike (P3; #282): less speech than
 * `GUARD_MIN_VOICED_MS` — nothing to send by it; else the speech found and the input — the PCM up to its last speech and
 * `GUARD_KEEP_SILENCE_MS` more, cut at its end only (times in it stay the PCM's own). `detect` is `speechIn` (the meeting
 * tests' scripted pieces give a stand-in: their constant runs are no sound to judge).
 */
export function speechInput(
  pcm: Buffer,
  detect: (pcm: Buffer) => Speech = speechIn,
): { speech: Speech; input: Buffer } | undefined {
  const speech = detect(pcm);
  if (speech.voicedMs < GUARD_MIN_VOICED_MS) return undefined;
  return { speech, input: pcm.subarray(0, speech.keep * 2) };
}

// ---- the second look at a confirmed unit (#465): the sound after what the speech check sends ----

/** Sound at or above this level is heard; a quiet room's own floor is lower. */
const HEARD_ABS_DB = -65;
/** Less heard sound than this after the check's part: nothing to look at again. */
const HEARD_MIN_MS = 100;
/** The unit's surroundings: the level a fifth of its frames stay under. */
const BED_PART = 0.2;
/** A voice that stands out is this far over the surroundings, for this many frames in a row (80 ms). */
const CLEAR_DB = 8;
const CLEAR_MIN_FRAMES = 4;
/** A buried voice (`loud_room`) counts from 1 s on (samples): in a steady noise the model hears shorter ones that are none. */
const BURIED_MIN = 1000 * SAMPLES_PER_MS;
/** … or, shorter, when it goes on from the sound sent anyway: begun at most this long after it. */
const GOES_ON = 100 * SAMPLES_PER_MS;

/**
 * The sound the speaker model is asked about: the whole unit with its first `sure` samples — what the speech check
 * sends anyway — silenced, so a faint voice is not judged beside a loud one and times stay the unit's. Undefined when
 * there is nothing to hear after them. `alone`: words asked about wherever they are.
 */
export function restOf(pcm: Buffer, sure: number, alone: readonly Alone[] = []): Buffer | undefined {
  const rest = Buffer.from(pcm);
  rest.fill(0, 0, sure * 2);
  for (const a of alone) pcm.copy(rest, a.from * 2, a.from * 2, a.to * 2);
  const n = rest.length >> 1;
  let heard = 0;
  for (const [i, f] of frameFeatures(rest).entries())
    if (f.db >= HEARD_ABS_DB) heard += Math.min(GUARD_FRAME, n - i * GUARD_FRAME);
  return heard >= HEARD_MIN_MS * SAMPLES_PER_MS ? rest : undefined;
}

/** The sample a model's time (seconds) stands for: a span compared in whole samples loses nothing to a float's error. */
const sample = (seconds: number) => Math.round(seconds * RATE);

/**
 * How many samples of a confirmed unit to send, given the voices (seconds) the speaker model heard in `restOf`: up to
 * the last one that stands out of its surroundings and `GUARD_KEEP_SILENCE_MS` more — never less than `sure`. A voice
 * as loud as the sound around it (a crowd's murmur, a steady noise taken for one) does not count, and neither does
 * the sound before `sure`, which the model was not given. The model ends its voices inside the unit: an answer with one
 * more than 20 ms past its end is none, and `sure` stands. `buried` (`loud_room`): a voice as loud as its surroundings counts too, when
 * what is left of it after `sure` is long or goes on from the sound before `sure` (never from another buried voice) —
 * judged in whole samples, and only when no voice of the answer ends past the unit, not even by the 20 ms let by above.
 * Nothing then stops a voice the model wrongly hears in the noise (user decision 2026-12-26).
 */
export function withVoices(
  pcm: Buffer,
  sure: number,
  voices: readonly { start: number; end: number }[],
  buried = false,
): number {
  const n = pcm.length >> 1;
  if (voices.some((v) => v.end * RATE > n + GUARD_FRAME)) return sure;
  const db = frameFeatures(pcm).map((f) => f.db);
  const clear = [...db].sort((a, b) => a - b)[Math.floor(db.length * BED_PART)]! + CLEAR_DB;
  const frame = (samples: number) => Math.floor(samples / GUARD_FRAME);
  const inside = voices.every((v) => sample(v.end) <= n);
  let keep = sure;
  for (const v of voices) {
    let run = 0;
    const from = Math.max(sure, v.start * RATE);
    const left = sample(v.end) - Math.max(sure, sample(v.start));
    const goesOn = sure > 0 && left > 0 && sample(v.start) <= sure + GOES_ON;
    const counts = buried && inside && (left >= BURIED_MIN || goesOn);
    const own = db.slice(frame(from), frame(v.end * RATE));
    if (!counts && !own.some((x) => (run = x >= clear ? run + 1 : 0) >= CLEAR_MIN_FRAMES)) continue;
    keep = Math.max(keep, Math.round(v.end * RATE) + GUARD_KEEP_SILENCE_MS * SAMPLES_PER_MS);
  }
  return Math.min(n, keep);
}

/**
 * A short sound standing alone in a unit (#465, samples): `from`–`to` is the span transcribed for it (0.3 s before,
 * 0.5 s after), `after`–`before` the quiet around it: from the end of the sound before to the start of the next one.
 */
export type Alone = { start: number; end: number; from: number; to: number; after: number; before: number };
/** At most this long, with nothing over the surroundings for this long on each side (a unit's edge is quiet). */
const ALONE_LONG_MS = 2200;
const ALONE_GAP_MS = 1500;
const ALONE_QUIET_DB = 5;
const ALONE_LEAD_MS = 300;
/** A shorter unit (a tail, a short last piece) has no such word: Whisper writes one that is nearly all it gets. */
const ALONE_UNIT_MIN_MS = 4000;
/** At most this many words of a unit are transcribed again (the step's time). */
const ALONE_MAX = 6;

/** The short sounds standing alone in a unit, by level only; whether one is a voice is the speaker model's to say. */
export function aloneIn(pcm: Buffer): Alone[] {
  const n = pcm.length >> 1;
  if (n < ALONE_UNIT_MIN_MS * SAMPLES_PER_MS) return [];
  const db = frameFeatures(pcm).map((f) => f.db);
  const bed = [...db].sort((a, b) => a - b)[Math.floor(db.length * BED_PART)]!;
  /** Sounds this far over the surroundings, `CLEAR_MIN_FRAMES` or longer; ones closer than `join` samples are one. */
  const sounds = (over: number, join: number) => {
    const out: { start: number; end: number }[] = [];
    let run = 0;
    for (const [i, x] of db.entries()) {
      run = x >= Math.max(bed + over, HEARD_ABS_DB) ? run + 1 : 0;
      if (run < CLEAR_MIN_FRAMES) continue;
      const start = (i + 1 - run) * GUARD_FRAME;
      const end = Math.min(n, (i + 1) * GUARD_FRAME);
      const last = out.at(-1);
      if (last && start - last.end < join) last.end = end;
      else out.push({ start, end });
    }
    return out;
  };
  const gap = ALONE_GAP_MS * SAMPLES_PER_MS;
  const lead = ALONE_LEAD_MS * SAMPLES_PER_MS;
  const near = sounds(ALONE_QUIET_DB, 0);
  return sounds(CLEAR_DB, gap)
    .filter((s) => s.end - s.start <= ALONE_LONG_MS * SAMPLES_PER_MS)
    .map((s) => {
      // Its own faint edges are no neighbour.
      const others = near.filter((x) => x.start < s.start - lead || x.end > s.end + lead);
      return {
        ...s,
        from: Math.max(0, s.start - lead),
        to: Math.min(n, s.end + GUARD_KEEP_SILENCE_MS * SAMPLES_PER_MS),
        after: Math.max(0, ...others.filter((x) => x.start < s.start).map((x) => x.end)),
        before: Math.min(n, ...others.filter((x) => x.end > s.end).map((x) => x.start)),
      };
    })
    .filter((s) => (!s.after || s.after <= s.start - gap) && (s.before === n || s.before >= s.end + gap));
}

/**
 * Of `alone`, the ones the model heard a voice in: for `HEARD_MIN_MS` of the clear sound itself — a voice only beside it,
 * in the span transcribed around it, is another's. An answer more than 20 ms past the unit's end is none, as in
 * `withVoices`; here in whole samples, so exactly 20 ms counts at any time (what is sent is not decided here).
 */
export function saidAlone(
  pcm: Buffer,
  alone: readonly Alone[],
  voices: readonly { start: number; end: number }[],
): Alone[] {
  if (voices.some((v) => sample(v.end) > (pcm.length >> 1) + GUARD_FRAME)) return [];
  const least = HEARD_MIN_MS * SAMPLES_PER_MS;
  return alone
    .filter((a) =>
      voices.some((v) => Math.min(sample(v.end), a.end) - Math.max(sample(v.start), a.start) >= least),
    )
    .slice(0, ALONE_MAX);
}

const letters = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

/** A unit's words with their times in it (ms, inside the sound sent). */
type Said = { start: number; end: number; text: string };

/**
 * Whether a unit's words already have the word standing alone at `at` (#465; the one rule, for adding it and for
 * measuring): a segment lies in the quiet around it (its times up to 0.3 s loose), or one from before that quiet ends
 * in the word with what it says (`said`). One that runs on past the quiet is the next sentence, whatever it begins with.
 */
export function hasWord(
  segments: readonly Said[],
  at: Pick<Alone, "start" | "end" | "after" | "before">,
  said: string,
): boolean {
  const word = letters(said);
  return segments.some((s) => {
    const text = letters(s.text);
    const [from, to] = [s.start * SAMPLES_PER_MS, s.end * SAMPLES_PER_MS];
    const loose = ALONE_LEAD_MS * SAMPLES_PER_MS;
    if (!text || to <= at.start - ALONE_GAP_MS * SAMPLES_PER_MS || to > at.before + loose) return false;
    return from >= at.after - loose || (!!word && to > at.start && text.endsWith(word));
  });
}

/**
 * What a unit's words lack (#465), in order: `answers[i]`, transcribed of `alone[i]` by itself, kept inside its span
 * when the unit's own words do not have it (`hasWord`) and it is more than known invented phrases. Only text with a
 * letter or a digit in it. An answer missing: none of them is taken (which is whose cannot be told).
 */
export function missedWords(
  segments: readonly Said[],
  alone: readonly Alone[],
  answers: readonly (readonly Said[])[],
): Said[] {
  if (answers.length !== alone.length) return [];
  return alone.flatMap((a, i) => {
    const [from, to] = [Math.floor(a.from / SAMPLES_PER_MS), Math.ceil(a.to / SAMPLES_PER_MS)];
    const own = answers[i]!.filter((s) => s.start >= from && s.start < to && letters(s.text)).map((s) => ({
      ...s,
      end: Math.min(s.end, to),
    }));
    const said = own.map((s) => s.text).join(" ");
    return onlyPhrases(letters(said.normalize("NFC"))) || hasWord(segments, a, said) ? [] : own;
  });
}

/** A stretch with no words this long, with this much speech in it, is one whose words are missing (#653). */
const UNSAID_MIN_MS = 3000;
const UNSAID_SPEECH_MS = 1500;
/** A segment this long accounts for no more sound than its letters take, slowly said, and a second more. */
const UNSAID_LONG_MS = 20_000;
const UNSAID_LETTER_MS = 400;
const UNSAID_SLACK_MS = 1000;
/** Of the stretch, the part the speaker model must hear a voice in; the letters a second its words have at least. */
const UNSAID_VOICE = 0.6;
const UNSAID_LETTERS_S = 2;
/** Text that packs tighter than this repeats itself (Whisper's own limit, which its first answer alone does not get). */
const UNSAID_REPEATS = 2.4;

/** Letters and digits, composed (a decomposed syllable is one letter), in code points. */
const letterCount = (s: string) => [...letters(s.normalize("NFC"))].length;

/**
 * #653: the first stretch (whole ms, in the time of the sound sent) that has speech in it and no words: Whisper now
 * and then ends its answer after a sentence, or jumps over some. `segments`: all the unit's words as they stand (#465's
 * short ones too), in any order.
 */
export function unsaid(pcm: Buffer, segments: readonly Said[]): { from: number; to: number } | undefined {
  const end = bytesMs(pcm.length);
  const frameMs = GUARD_FRAME / SAMPLES_PER_MS;
  const byStart = [...segments].sort((a, b) => a.start - b.start).concat({ start: end, end, text: "" });
  let speech: boolean[] | undefined;
  let at = 0;
  for (const s of byStart) {
    if (s.start - at >= UNSAID_MIN_MS) {
      speech ??= speechFrames(pcm);
      const n = speech.slice(Math.ceil(at / frameMs), Math.floor(s.start / frameMs)).filter(Boolean).length;
      if (n * frameMs >= UNSAID_SPEECH_MS) return { from: at, to: s.start };
    }
    const slow = s.start + letterCount(s.text) * UNSAID_LETTER_MS + UNSAID_SLACK_MS;
    at = Math.max(at, s.end - s.start < UNSAID_LONG_MS ? s.end : Math.min(s.end, slow));
  }
  return undefined;
}

/**
 * #653: whether the speaker model heard a voice in most of a stretch of `ms`: the union of its voices (seconds in the
 * stretch), whoever speaks, as they are — no pause between them filled. An answer more than 20 ms past the end: no
 * (in whole samples, as `saidAlone`).
 */
export function mostlyVoice(voices: readonly { start: number; end: number }[], ms: number): boolean {
  const n = ms * SAMPLES_PER_MS;
  if (voices.some((v) => sample(v.end) > n + GUARD_FRAME)) return false;
  let said = 0;
  let at = 0;
  for (const v of [...voices].sort((a, b) => a.start - b.start)) {
    const [from, to] = [Math.max(at, sample(v.start)), Math.min(n, sample(v.end))];
    said += Math.max(0, to - from);
    at = Math.max(at, to);
  }
  return said >= n * UNSAID_VOICE;
}

/** #653: whether a stretch's words may be taken: enough of them for its `ms`, not one thing over and over. */
export function plausible(words: readonly Said[], ms: number): boolean {
  const text = words
    .map((w) => w.text)
    .join(" ")
    .normalize("NFC");
  const bytes = Buffer.from(text);
  return (
    letterCount(text) >= (ms / 1000) * UNSAID_LETTERS_S &&
    bytes.length <= deflateSync(bytes).length * UNSAID_REPEATS &&
    !onlyPhrases(text)
  );
}

export type RawSegment = { start: number; end: number; text: string };

/**
 * The worker's segments (seconds from the input's start) kept for display (P3, Q9): finite and in order, inside the
 * input, a non-empty text (trimmed — never cut: the length limit is the shown text's, after masking — replan 3, RT8),
 * and none starting within `GUARD_END_MS` of the input's real end
 * (after the silence cut — Whisper's last words there are mostly invented).
 */
export function keptSegments(segments: readonly RawSegment[], inputMs: number): RawSegment[] {
  const out: RawSegment[] = [];
  const endS = inputMs / 1000;
  for (const s of segments) {
    if (!Number.isFinite(s.start) || !Number.isFinite(s.end) || s.start < 0 || s.end < s.start) continue;
    const text = s.text.trim();
    if (!text) continue;
    if (s.start >= endS - GUARD_END_MS / 1000) continue;
    out.push({ start: s.start, end: Math.min(s.end, endS), text });
  }
  return out;
}

// ---- the output filter: what is never shown (RT5) ----

/**
 * Phrases Whisper makes of silence, noise and music in Korean (① measurement: every silent or noisy 1–5 s tail came back
 * as "감사합니다." or "다음 영상에서 만나요."; and the ones it is known for). Compared with spaces and punctuation removed.
 */
export const HALLUCINATED_PHRASES: readonly string[] = [
  "감사합니다",
  "고맙습니다",
  "시청해 주셔서 감사합니다",
  "끝까지 시청해 주셔서 감사합니다",
  "다음 영상에서 만나요",
  "다음 영상에서 뵙겠습니다",
  "구독과 좋아요 부탁드립니다",
  "구독 좋아요 알림 설정 부탁드립니다",
  "좋아요와 구독 부탁드립니다",
  "안녕히 계세요",
  // ① measurement: Whisper's answer to a noisy tail (Korean and kana in one word).
  "요ぜ",
];

/** Letters and digits only (spaces, punctuation and symbols removed), lower case. */
const normalize = (s: string) =>
  s
    .normalize("NFC")
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .toLowerCase();
const PHRASES = [...new Set(HALLUCINATED_PHRASES.map(normalize))].sort((a, b) => b.length - a.length);

/**
 * The text is made of known phrases only (any number, in any order — PR #293 r4: consumed to its end, however often a
 * phrase repeats; every match shortens it, so this ends).
 */
export function onlyPhrases(text: string): boolean {
  let left = normalize(text);
  while (left) {
    const p = PHRASES.find((x) => left.startsWith(x));
    if (!p) return false;
    left = left.slice(p.length);
  }
  return true;
}

/**
 * The scripts of each fixed source language (RT5; PR #293 r10: every fixed language, not Korean only): Latin always
 * (names and words in Latin letters are said in meetings) — Korean Hangul, Japanese kana and Han, Chinese Han.
 */
const WRITING: Record<string, RegExp> = {
  ko: /[\p{Script=Hangul}\p{Script=Latin}]/u,
  en: /\p{Script=Latin}/u,
  ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}\p{Script=Latin}]/u,
  zh: /[\p{Script=Han}\p{Script=Latin}]/u,
};

/**
 * Not in the meeting's own writing (RT5): letters, none of them in the source language's scripts (`WRITING`). A
 * sentence with a foreign word in it ("さくら입니다", "the 会议 notes") is in the meeting's language. `auto` (null — the
 * language detected) and any other: never judged.
 */
function foreignScript(text: string, language: string | null): boolean {
  const own = language !== null && Object.hasOwn(WRITING, language) ? WRITING[language] : undefined;
  if (!own) return false;
  const letters = text.match(/\p{L}/gu) ?? [];
  return letters.length > 0 && !letters.some((c) => own.test(c));
}

/**
 * The output filter (RT5 — the correctness rule for hallucinations; the speech check before a call only saves calls),
 * on one call's answer as the worker gave it (its protocol checks passed — before any cut for display, PR #293 r5):
 * - **known phrases** are judged on the answer's text **all together** (PR #293 r5: however Whisper split it — "다음
 *   영상에서" / "만나요." is still one known phrase, and "감사합니다." after a sentence is a closing word): only known
 *   phrases → nothing of the answer is shown;
 * - **another writing** is judged segment by segment: a segment with no letter of the source language's scripts goes
 *   (Korean: no Hangul and no Latin letter), the meeting's own sentences of the same answer stay.
 * `filtered`: nothing of it is shown. The confirmed transcript never passes through this (its one use of the list:
 * `heard`, meetings/service.ts).
 */
export function filterAnswer(
  segments: readonly RawSegment[],
  language: string | null,
): { segments: RawSegment[]; filtered: boolean } {
  const said = segments.filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.text.trim());
  if (!said.length) return { segments: [], filtered: false };
  if (onlyPhrases(said.map((s) => s.text).join(" "))) return { segments: [], filtered: true };
  const kept = said.filter((s) => !foreignScript(s.text, language));
  return { segments: kept, filtered: !kept.length };
}

/** One text is only known hallucinated phrases, or (one segment) not in the meeting's writing — for the tests' tables. */
export function hallucinated(text: string, language: string | null): boolean {
  return onlyPhrases(text) || foreignScript(text, language);
}

// ---- the tail (RT1–RT4: coarse and simple — provisional lines are shown only, and replaced) ----

/** One provisional line: its text, where it starts and ends in the tab's sample stream, and the piece it starts in. */
export type LiveLine = {
  from: number;
  to: number;
  seq: number;
  text: string;
  /** #300: the shown answer that recognized it (`LiveTail.calls` then) — later answers may only keep it on screen. */
  call?: number;
};

/** What one call sends and how its answer maps back (copied when it was planned). */
export type LivePlan = {
  gen: number;
  /** The window's start and its (cut) input's end, in the stream. */
  from: number;
  to: number;
  /** Which piece each part of the window is (its stream start), in order. */
  pieces: { at: number; seq: number }[];
  /** The input (16 kHz mono s16) and its length. */
  pcm: Buffer;
  inputMs: number;
  /** The held sound's end (in the stream). */
  rawEnd: number;
};

export type FrameResult =
  | { ok: true; kept: number; gap: boolean }
  /** It overlaps what came before without being a repeat of it (review Q3: `[sample, sample + n)` checked whole). */
  | { ok: false; code: "meeting_live_order" };

/** Held PCM: one frame's part — its piece, its first sample's place in the stream. */
type Chunk = { seq: number; at: number; pcm: Buffer };

/**
 * One meeting's live tail (in memory only — PR #293 replan RT1–RT4). Places are the tab's sample stream (`at`); pieces
 * are only numbers:
 * - **RT1** a confirmed commit of piece K drops every chunk of a piece ≤ K and every line starting in one; frames of such
 *   a piece are not taken any more (a commit before any sound came is remembered the same way). No cut, no sample range.
 * - **RT2** any doubt about continuity — a hole in the stream, the tab's `reset`, a piece starting before the last one
 *   received ended (or a start disagreeing with its own earlier frames), more than `bufferMs` held — drops everything:
 *   PCM, lines, the call under way (its generation), the last call's place.
 * - **RT3** lines carry no meeting time: they are shown after the confirmed transcript, in order.
 * - **RT4** a call takes the newest `windowMs` of what is held; its answer replaces every line not ending before its
 *   window. A call needs `minNewMs` of sound since the last one and speech after the last input's end less
 *   `GUARD_END_MS` (a last word dropped by the end rule is sent again once sound follows it).
 */
export class LiveTail {
  /** Raised by every reset and discard: a call planned before answers into nothing. */
  gen = 0;
  /** Resets so far (holes, doubts, the buffer's limit). */
  gaps = 0;
  /** When the last frame came (the service's clock). */
  lastFrameAt = 0;
  /** The provisional lines, in order. */
  lines: LiveLine[] = [];
  /** #300: answers shown so far — the lines of the last one (`call === calls`) are what it recognized itself. */
  calls = 0;
  /** The worker's failures in a row while this meeting's lines are made, and when the next try may run. */
  failures = 0;
  retryAt = 0;
  /** The highest piece confirmed so far (0: none). */
  confirmedSeq = 0;
  /**
   * Whisper's `language` for its calls and the filter's (#287 merged): the meeting's source language, fixed for the
   * meeting; null under `auto` (detected — no foreign-script check).
   */
  language: string | null = "ko";
  private chunks: Chunk[] = [];
  /** The last frame taken: its piece, its end in the piece, its end in the stream. */
  private last: { seq: number; sample: number; at: number } | undefined;
  /** Where each piece starts in the stream (`at - sample` of its frames). */
  private readonly starts = new Map<number, number>();
  /** The last call: the held sound's end, and the end of the input it sent. */
  private calledRaw: number | undefined;
  private calledInput: number | undefined;

  constructor(private readonly maxSamples = LIVE.bufferMs * SAMPLES_PER_MS) {}

  private held(): number {
    return this.chunks.reduce((n, c) => n + (c.pcm.length >> 1), 0);
  }

  bytes(): number {
    return this.held() * 2;
  }

  /** Any frame came (a tail made for a meeting with no sound yet, or only by a commit, has none). */
  heard(): boolean {
    return this.last !== undefined;
  }

  /** #300: the stream's place heard so far (the newest frame's end; 0: none) — a line starting at or after it is newer. */
  heardAt(): number {
    return this.last?.at ?? 0;
  }

  /** Milliseconds until the piece being recorded is due (from the newest frame's place and its arrival), or undefined. */
  dueInMs(now: number, pieceMs: number): number | undefined {
    if (!this.last) return undefined;
    return pieceMs - (this.last.sample / SAMPLES_PER_MS + Math.max(0, now - this.lastFrameAt));
  }

  /** RT2: everything goes — PCM, lines, a call under way, the last call's place. */
  private reset(): void {
    this.chunks = [];
    this.lines = [];
    this.calledRaw = undefined;
    this.calledInput = undefined;
    this.gen++;
    this.gaps++;
  }

  /**
   * A frame (Q3, RT1, RT2): `pcm` at `[sample, sample + n)` of piece `seq`, `at` its first sample in the stream; `reset`:
   * the tab says what it sent since a piece's start is uncertain. A frame of a confirmed piece, or a repeat of what came,
   * is taken as nothing; one overlapping the last frame is refused. Any doubt about continuity starts over (RT2).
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
    const doubt =
      reset ||
      (l !== undefined && at !== l.at) ||
      (known !== undefined && known !== start) ||
      // A new piece starting before the last one received ended: its boundary was noted late (RT2 — whatever the tab's
      // one-time `reset` said or did not).
      (l !== undefined && seq > l.seq && start < l.at) ||
      // A piece skipped (RT7): the tab's sound stopped for a while (its context suspended), whatever the stream says.
      (l !== undefined && seq > l.seq + 1);
    if (doubt) this.reset();
    this.starts.set(seq, start);
    this.last = { seq, sample: end, at: at + n };
    this.lastFrameAt = now;
    // A confirmed piece's frame (RT1): its place counted (continuity), its sound not taken.
    if (seq <= this.confirmedSeq) return { ok: true, kept: 0, gap: doubt };
    this.chunks.push({ seq, at, pcm: Buffer.from(pcm) });
    let gap = doubt;
    if (this.held() > this.maxSamples) {
      // RT2: past the buffer's limit, everything starts over from this frame.
      this.reset();
      this.chunks = [{ seq, at, pcm: Buffer.from(pcm) }];
      gap = true;
    }
    return { ok: true, kept: n, gap };
  }

  /**
   * A confirmed commit of piece `seq` stored (RT1): every chunk of a piece ≤ `seq` and every line starting in one go;
   * later frames of those pieces are not taken.
   */
  commit(seq: number): void {
    if (seq <= this.confirmedSeq) return;
    this.confirmedSeq = seq;
    this.chunks = this.chunks.filter((c) => c.seq > seq);
    this.lines = this.lines.filter((l) => l.seq > seq);
  }

  /**
   * The next call, if one is due (RT4): at least `minTailMs` held; at least `minNewMs` received since the last call; the
   * newest `windowMs`; speech in it (`speechInput`, a saving only here — RT5) ending after the last call's input end
   * less `GUARD_END_MS`; the input cut after its last speech. Undefined otherwise.
   */
  plan(): LivePlan | undefined {
    const total = this.held();
    if (!this.chunks.length || total < LIVE.minTailMs * SAMPLES_PER_MS) return undefined;
    const runFrom = this.chunks[0]!.at;
    const runTo = runFrom + total;
    if (
      this.calledRaw !== undefined &&
      runTo - Math.max(this.calledRaw, runFrom) < LIVE.minNewMs * SAMPLES_PER_MS
    )
      return undefined;
    const from = Math.max(runFrom, runTo - LIVE.windowMs * SAMPLES_PER_MS);
    // Only the chunks the window reaches, copied once (PR #293 r4: never the whole held run); the input is a view of it.
    const reach = this.chunks.filter((c) => c.at + (c.pcm.length >> 1) > from);
    const window = Buffer.concat(reach.map((c) => c.pcm)).subarray((from - reach[0]!.at) * 2);
    const said = speechInput(window);
    if (!said) return undefined;
    const sp = said.speech;
    if (
      this.calledInput !== undefined &&
      from + sp.lastVoiced <= this.calledInput - GUARD_END_MS * SAMPLES_PER_MS
    )
      return undefined;
    const pieces: LivePlan["pieces"] = [];
    for (const c of this.chunks)
      if (c.at + (c.pcm.length >> 1) > from && pieces.at(-1)?.seq !== c.seq)
        pieces.push({ at: Math.max(c.at, from), seq: c.seq });
    return {
      gen: this.gen,
      from,
      to: from + sp.keep,
      pieces,
      pcm: said.input,
      inputMs: sp.keep / SAMPLES_PER_MS,
      rawEnd: runTo,
    };
  }

  /**
   * A call's answer (once the service checked it may still be shown): `stale` when a reset or a discard came meanwhile
   * (`gen`); `filtered` when the output filter keeps nothing of it (RT5, `filterAnswer`: the lines as they were); else
   * `shown` — its lines (the segments kept, not in a piece confirmed meanwhile; `added` of them) replace every line not
   * ending before its window (RT4).
   */
  apply(
    plan: LivePlan,
    segments: readonly RawSegment[],
    language: string | null,
  ): { status: "shown" | "filtered" | "stale"; added: number } {
    if (plan.gen !== this.gen) return { status: "stale", added: 0 };
    this.calledRaw = Math.max(this.calledRaw ?? 0, plan.rawEnd);
    this.calledInput = Math.max(this.calledInput ?? 0, plan.to);
    // The output filter on the answer as it came, then the end rule and the cut for display (PR #293 r5).
    const f = filterAnswer(segments, language);
    // Nothing of it shown, the lines as they were (the call still counts as done).
    if (f.filtered) return { status: "filtered", added: 0 };
    const kept = keptSegments(f.segments, plan.inputMs);
    const fresh: LiveLine[] = [];
    const call = ++this.calls;
    for (const s of kept) {
      const from = plan.from + Math.round(s.start * RATE);
      let seq = plan.pieces[0]?.seq ?? 0;
      for (const p of plan.pieces) if (p.at <= from) seq = p.seq;
      if (seq <= this.confirmedSeq) continue;
      fresh.push({
        from,
        to: plan.from + Math.max(Math.round(s.end * RATE), Math.round(s.start * RATE) + 1),
        seq,
        text: s.text,
        call,
      });
    }
    this.lines = [...this.lines.filter((l) => l.to <= plan.from), ...fresh];
    return { status: "shown", added: fresh.length };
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
    // A clock set back never takes tokens away (PR #293 r6): no time passed, the last moment kept.
    this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, now - this.at) / 1000) * this.rate);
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
