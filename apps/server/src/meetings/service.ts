import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  AUDIO_LIMITS,
  frameExternal,
  MEETING_CLOSED,
  MEETING_FAILED_SHORT,
  MEETING_LIMITS,
  MEETING_MINUTES_PROMPT,
  MEETING_MAX_PIECES,
  MEETING_OPEN,
  MEETING_STREAMS_PER_MEETING,
  MEETING_LIVE,
  meetingLines,
  meetingNameOf,
  meetingNameShown,
  meetingProvisionalText,
  meetingSpeaker,
  MEETING_PROVISIONAL_JOIN,
  MEETING_LIVE_LOG_CODES,
  type MeetingLine,
  type MeetingLiveCode,
  type MeetingStreamEvent,
  type ChatSettings,
  type MeetingCode,
  type MeetingPieceStatus,
  type MeetingPlace,
  type MeetingsState,
  type MeetingSourceLang,
  type MeetingTargetLang,
  type MeetingTranscript,
  type MeetingTranslationAccess,
  type MeetingView,
  type SetName,
} from "@agentlee/shared";
import type { Db } from "../db/client.js";
import {
  artifacts,
  meetingPieces,
  meetings,
  meetingSpeakerNames,
  meetingTranslationTargets,
} from "../db/schema.js";
import type { SettingsStore } from "../db/settings-store.js";
import { meetingCardId, type ConversationRow, type ConversationStore } from "../conversations/store.js";
import { ShareStore } from "../shares/store.js";
import type { AudioState } from "../audio/packages.js";
import type { AudioRunner } from "../audio/runner.js";
import { workFolders, type Fail } from "../audio/runner.js";
import { freeBytes } from "../audio/service.js";
import { logEvent, type EventLogger } from "../logging.js";
import { removeTree, writeInputCopy } from "../python/service.js";
import { RunAccessDenied } from "../connections/access.js";
import type { PublishInput } from "../notifications/compose.js";
import {
  IdempotencyConflictError,
  NotConversationOwnerError,
  RunBusyError,
  ShuttingDownError,
  type RunManager,
  type RunRow,
} from "../runtime/runs.js";
import {
  KNOWN_PLACEHOLDER,
  knownMasks,
  knownSecrets,
  scrubKnown,
  type KnownSecrets,
} from "../secrets/known.js";
import {
  jsonHolds,
  SECRET_BLOCKED,
  SecretBlocked,
  SEGMENT_NUMBERS,
  storedSegments,
} from "../secrets/serialized.js";
import { isInside } from "../fs-safety.js";
import { checkNames, namesShown, type OfferedName } from "./names.js";
import { CLEANUP_PENDING_KEY, setKey } from "../secrets/markers.js";
import { storagePaths } from "../storage/paths.js";
import {
  maskHeldAndShown,
  maskMeeting,
  maskStream,
  mayAdd,
  mayInsert,
  renderHeld,
  type Held,
  type Write,
} from "./redact.js";
import { bytesMs, msBytes, placeSegments, quietestCut, RATE, readWavPcm, wavHeader, wavOf } from "./pcm.js";
import { labelSpeakers } from "../audio/merge.js";
import { emptySpeakers, speakerOf, stitchWindow, type SpeakerState, type Turn } from "./speakers.js";
import {
  judgePrepared,
  prepareCells,
  maskReturned,
  MeetingTranslator,
  touchMeeting,
  revokeAll,
  type Approval,
  type FastCheck,
  type FastAnswer,
  type FastVerdict,
  type PreparedCells,
  type TranslationDeps,
  type TranslationLine,
} from "./translate.js";
import {
  LIVE,
  LiveGate,
  LiveTail,
  PIECE_SAMPLES_MAX,
  aloneIn,
  missedWords,
  restOf,
  saidAlone,
  mostlyVoice,
  plausible,
  unsaid,
  speechInput,
  withVoices,
  onlyPhrases,
  type Alone,
  type FrameResult,
  type LivePlan,
  type LiveTicket,
  type Speech,
} from "./provisional.js";
import type { LiveAnswer, LiveWorker, LiveWorkerFactory } from "./live-worker.js";
import {
  answerMeetingTool,
  MEETING_NOTE_FAILED,
  meetingNote,
  type MeetingToolAnswer,
  type MeetingToolInput,
} from "./live.js";

/**
 * 회의록 모드 (#273 stage ②): receiving a meeting's recording and transcribing it on this Mac.
 *
 * **Making one** (`create`): the admin's switch (off by default until the minutes exist — stage ④), the local
 * transcription installed and this user allowed to use it, the engine running here, free space; then the
 * conversation (`kind: "meeting"`) and its meeting row in one immediate transaction — one recording per user (a
 * partial unique index) and one on the whole server (checked in the same transaction). The recording tab gets a
 * session token; only its SHA-256 is stored.
 *
 * **Pieces** (`accept`): the session's tab only, `recording` or `finishing` (and never past the last piece 회의 종료
 * named). A piece is stored under its number once: the same bytes again is a success (a retry whose answer was lost),
 * other bytes under that number a conflict. The bytes were capped while they came in and checked to be WebM; they
 * live in the meeting's own folder (`meetings/<id>/`, apart from every scratch folder and from the conversation's
 * attachments). **회의 종료** (`finish`) names the last piece: once every piece up to it is in — or after a wait,
 * with the absent ones recorded as `missing` — and transcribed, the recording is over: `finalizing` (stage ④).
 *
 * **The worker** (only the server holding the data lock runs it): one step at a time on the whole server, its own
 * slot — independent of `audio_transcribe`'s (whose busy answer is unchanged). Pieces go strictly in order: ffmpeg
 * decodes the piece in its sandbox (its length checked), the unit to transcribe runs from the quiet point the last
 * piece was cut at to the quietest 200 ms of this piece's last 3 s (the last piece: to its end), MLX Whisper
 * transcribes it (never OpenRouter: a local failure marks the piece failed) — #282: only a unit with speech, up to
 * 0.5 s after its last speech (the provisional path's speech check); one without is done with no sentence — segment
 * times past the sound sent are cut or dropped, known secrets go (the unit's text joined with the piece before, so a
 * secret said across the cut is found too), and the last 180 s are labelled with speakers (Nemotron), their numbers
 * carried over from the window before (`speakers.ts`). Logs carry fixed codes, numbers and times only — never a word
 * of the meeting.
 *
 * **No recovery** (확정 사항 4): at start every recording of another process is `stopped`; what was transcribed stays,
 * pieces not transcribed are discarded. A recording whose pieces stop coming is stopped too (a closed tab).
 * **Deleting** the conversation stops its step at once and removes its folder (and the deletion job checks again).
 *
 * **The end** (stage ④, ops §53.2): the final speaker pass is the worker's own step after every recording's (the whole
 * recording's PCM, Nemotron once, `labelSpeakers` — only `speaker` written: `final`, or `kept` when it cannot run);
 * then `finalizeStep`, on every pass, begins the minutes as a standard run once no reply runs in the conversation,
 * and judges its end (`done` with its one markdown artifact, else `failed` — 회의록 다시 만들기 starts another
 * attempt). A meeting's sound is kept only while it records or waits for its final pass; every other folder is
 * removed on every pass (`sweep`). The owner is notified of the end once per attempt.
 */

export type MeetingRow = typeof meetings.$inferSelect;
export type PieceRow = typeof meetingPieces.$inferSelect;

export class MeetingRefusal extends Error {
  constructor(
    readonly code: MeetingCode | MeetingLiveCode | "not_found",
    readonly status: number,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(code);
  }
}

/** The admin's 회의록 모드 switch (off unless turned on), stored in settings. */
export class MeetingSwitch {
  static readonly KEY = "meeting.enabled";
  constructor(private readonly settings?: Pick<SettingsStore, "get" | "set">) {}
  enabled(): boolean {
    return this.settings?.get(MeetingSwitch.KEY) === "on";
  }
  set(on: boolean): void {
    this.settings?.set(MeetingSwitch.KEY, on ? "on" : "off");
  }
}

/** Who reads a meeting in stage ③ (the stream's request, a run's token): its user, its conversation, a skill scope. */
export type MeetingReader = {
  userId: string;
  conversationId: string;
  skills?: readonly string[] | undefined;
};

/** One page following a meeting live (`GET /api/meetings/:id/events`). */
export type MeetingFollower = {
  /** Something may have changed: the page's stream reads again (the fingerprint decides whether it sends). */
  push: () => void;
  /** Closed by the service: `evicted` (a fifth page came), `gone` (switch off, deleted, the server closing). */
  close: (why: "evicted" | "gone") => void;
};

export type MeetingLimits = {
  /** Seconds of one piece (the recorder's restart interval). */
  pieceSeconds: number;
  /** A recording with no new piece for this long is stopped (a closed tab). */
  idleMs: number;
  /** 회의 종료 waits this long for pieces still on their way; the rest are recorded missing. */
  finishWaitMs: number;
  /** A hole in the numbers while later pieces are in: recorded missing after this. */
  gapWaitMs: number;
  /** How often the worker looks for work. */
  tickMs: number;
  /** One step (decode, words, speakers) at most this long; past it the piece fails. */
  stepTimeoutMs: number;
  /**
   * #653: the second look at speech with no words is over this long after its piece's step began — whatever it is
   * doing — and does not begin with less than `unsaidLeastMs` left of that.
   */
  unsaidEndMs: number;
  unsaidLeastMs: number;
  /** Free space a new meeting needs, and an upload. */
  createFreeBytes: number;
  uploadFreeBytes: number;
  /** #286: how often a provisional line is tried (never queued). */
  liveTickMs: number;
};

/** #465: the second look asks for any voice — fainter and shorter ones than the speakers' labels do. */
const RECHECK = { threshold: 0.3, minDuration: 0.1 } as const;

/**
 * #465: the answer for a unit with nothing but buried voices in it (`murmur`, `loud_room` only) is none when it is made
 * only of known invented phrases; any other unit's stays as it is (a said "감사합니다.").
 */
const heard = <T extends { text: string }>(segments: readonly T[], murmur: boolean): readonly T[] =>
  murmur && onlyPhrases(segments.map((s) => s.text).join(" ")) ? [] : segments;

const DEFAULT_LIMITS: MeetingLimits = {
  pieceSeconds: MEETING_LIMITS.pieceSeconds,
  idleMs: 150_000,
  finishWaitMs: 60_000,
  gapWaitMs: 90_000,
  tickMs: 1000,
  stepTimeoutMs: 5 * 60_000,
  unsaidEndMs: 23_000,
  unsaidLeastMs: 8_000,
  createFreeBytes: AUDIO_LIMITS.minFreeBytes,
  uploadFreeBytes: 512 * 1024 * 1024,
  liveTickMs: LIVE.tickMs,
};

export type MeetingServiceOptions = {
  db: Db;
  dataDir: string;
  conversations: Pick<
    ConversationStore,
    "create" | "get" | "message" | "onDeleted" | "append" | "becomeMeeting"
  >;
  /** Stage ④: the run manager — the minutes are a standard run (`begin`), followed by its row. */
  runs?: Pick<RunManager, "begin" | "get" | "active" | "interrupt">;
  /** Stage ④: the notifications (bound late, as every publishing point's). */
  notifications?: () => MeetingNotifier | undefined;
  runner: AudioRunner;
  /** The app's pinned audio set (packages and models), as `audio_transcribe` uses it. */
  state: () => AudioState;
  switch: MeetingSwitch;
  /** This user may use the local transcription now (`audio-transcription` allowed). */
  allowed: (userId: string) => boolean;
  /** The account is active (stage ③'s reads: the live stream, the tool, the turn's note). Default: yes. */
  active?: (userId: string) => boolean;
  log?: EventLogger | undefined;
  now?: () => number;
  limits?: Partial<MeetingLimits>;
  /** Tests: the free space of the data volume. */
  freeBytes?: (dataDir: string) => number;
  /** The registry whose registrations mark the held words (default: the process's own). */
  registry?: KnownSecrets;
  /**
   * Stored words masked in place (a value registered later): the old bytes may still be in the WAL — the clean-up
   * marker is set in that transaction and this asks for the checkpoint after it (`StoredRescrub.cleanup`).
   */
  cleanup?: () => void;
  /**
   * 실시간 번역 (#287): the meeting's Claude adapter, the run check (Haiku on its connection), usage and the one-off
   * sessions' forgetting. Without it no meeting is translated (translation is never available).
   */
  translation?: TranslationDeps;
  /**
   * #286: the resident provisional worker of each generation (`sandboxedLiveWorker`; tests a fake). Without it no
   * provisional line is made and the live route refuses (`meeting_live_off`).
   */
  liveWorker?: LiveWorkerFactory;
  /**
   * #282: the speech check of a confirmed unit — default `speechIn`, the provisional path's own (one rule:
   * `speechInput`). Tests only: a stand-in for the scripted pieces, whose constant runs are no sound to judge.
   */
  speech?: (pcm: Buffer) => Speech;
  /** #653: where a unit's words are missing — default `unsaid`. Tests only: scripted answers do not fit their sound. */
  unsaid?: typeof unsaid;
};

/**
 * The provisional text shown at most this long (replan 3, RT8: the limit is the shown text's, after it was masked —
 * nothing is cut before): its newest words kept, never half a surrogate pair or half a placeholder. Exported for tests.
 */
export function cutShown(text: string, max = MEETING_LIMITS.segmentChars): string {
  if (text.length <= max) return text;
  let at = text.length - max;
  const c = text.charCodeAt(at);
  if (c >= 0xdc00 && c <= 0xdfff) at++;
  // Never inside a mask's placeholder (PR #293 r14): cut there, the whole placeholder goes with what is cut.
  const n = KNOWN_PLACEHOLDER.length;
  for (let i = text.indexOf(KNOWN_PLACEHOLDER, Math.max(0, at - n + 1)); i >= 0 && i < at;) {
    if (i + n > at) {
      at = i + n;
      break;
    }
    i = text.indexOf(KNOWN_PLACEHOLDER, i + 1);
  }
  return text.slice(at);
}

/** Whisper's `language` for a meeting's words (#287): its source language, none (detected) under `auto`. */
const sttLanguage = (m: Pick<MeetingRow, "sourceLang">): string | null =>
  m.sourceLang === "auto" ? null : m.sourceLang;

/** What a meeting's end needs of the notifications (`NotificationService`). */
export type MeetingNotifier = {
  wants?(userId: string, kind: "meeting_done" | "meeting_failed"): boolean;
  publish(userId: string, input: PublishInput, opts?: { dedupeKey?: string }): unknown;
};

/**
 * The minutes run's idempotency key (review R1): in a space no client key can name (`/` is outside the
 * `Idempotency-Key` pattern), one per meeting and attempt.
 */
export const minutesKey = (conversationId: string, attempt: number) =>
  `meeting-minutes/${conversationId}/${attempt}`;

/** Thrown inside `begin`'s transaction when the minutes run could not be linked to its meeting (all rolled back). */
class MinutesNotLinked extends Error {}

const OPEN = ["recording", "finishing"] as const;
const TERMINAL: ReadonlySet<MeetingPieceStatus> = new Set(["done", "failed", "missing", "discarded"]);
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
const TITLE_TIME = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul",
  month: "long",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

type Segment = { start: number; end: number; text: string; speaker: number | null; lang?: string };
/** A piece with its place on the meeting's timeline (from the scan). */
type Placed = PieceRow & { at: number };
type Job =
  | { kind: "piece"; meeting: MeetingRow; row: Placed; prev: Placed | undefined }
  | { kind: "flush"; meeting: MeetingRow; row: Placed }
  | { kind: "speakers"; meeting: MeetingRow; row: Placed };
/** Stage ④: the final speaker pass of a meeting `finalizing` with no `final_pass` yet (its own kind of step). */
type FinalJob = { kind: "final"; meeting: MeetingRow };

/**
 * An end asked for (the ledger, RE1): `stop` — a recording `stopped` with `code` (`row`: a piece's failure written with
 * it); `fail` — a pass or minutes `failed` with `code` (this attempt's run stopped); `judge` — the start's judgement
 * of a pass or minutes the last process left (`recoverEnd`). `boot`: the start's own (the routes stay closed).
 */
type StopEnd = {
  kind: "stop";
  code: MeetingCode;
  row?: Placed;
  set?: Partial<Pick<PieceRow, "offsetMs" | "durationMs">>;
  /** The piece still in that step (a time limit: the piece still being transcribed, or its tail still due). */
  only?: "transcribing" | "cut";
  boot?: boolean;
};
type FinishEnd =
  | { kind: "fail"; code: MeetingCode; attempt: number; runId: string | null; boot?: boolean }
  | { kind: "judge"; attempt: number; runId: string | null; boot: true };
type PendingEnd = StopEnd | FinishEnd;
/**
 * A meeting's ends asked for, by phase (review r8, rule E): `stop` for its recording (recording, finishing), `finish`
 * for its pass and minutes (finalizing, ended — for one attempt). The first intent of each phase wins; one of the
 * other phase never hides it.
 */
type Ends = { stop?: StopEnd; finish?: FinishEnd };

/**
 * #286: the provisional step holding the slot — the worker's start (and warm-up) or one call. `dropped`: its answer is
 * not shown (it gave way to confirmed work, or its meeting's lines were discarded); `yieldedAt`: when confirmed work
 * came (the wait until the slot is free again is logged).
 */
type LiveRun = {
  meetingId: string;
  kind: "start" | "call";
  dropped: boolean;
  yieldedAt?: number;
  /** Told when confirmed work comes (a start then waits at most the budget for its `ready`). */
  onYield?: () => void;
};

/** Which step a job is (the same step picked again right after it ended is left to the next tick). */
const jobKey = (job: Job | FinalJob) =>
  job.kind === "final" ? `final:${job.meeting.conversationId}` : `${job.kind}:${job.row.id}`;

/**
 * One placed piece of the whole meeting's WAV: its decoded PCM file goes once, at `start`; `bytes` is the file's real
 * size (bytes of samples).
 */
export type FinalPart = { seq: number; start: number; bytes: number };

/**
 * A decoded piece's PCM file of `size` bytes is the one counted (`durationMs`): whole samples, and the very rounding that
 * gave its counted length when it was decoded (`bytesMs`) gives it again from this size (PR #278 review r3 P3) —
 * anything else is a damaged file.
 */
export const pcmFits = (size: number, durationMs: number): boolean =>
  size % 2 === 0 && bytesMs(size) === durationMs;

/**
 * Where each transcribed piece's PCM goes in the whole meeting's WAV (#273 stage ④, review R6) — the timeline of
 * `placed()`: every `done` piece with a decoded length once, at `msBytes(at)`, with its file's real size (`sizes`);
 * failed, missing and other pieces are silence. `total` is the real end of the last placed piece, or of the last
 * piece without sound (a missing one counts at its nominal length) — whichever is later. Overlaps (rounding) are cut
 * from the front of the later piece when the file is written; gaps are zeros.
 */
export function finalLayout(
  rows: readonly { seq: number; status: MeetingPieceStatus; at: number; durationMs: number | null }[],
  nominalMs: number,
  sizes: ReadonlyMap<number, number> = new Map(),
): { parts: FinalPart[]; total: number } {
  let total = 0;
  const parts: FinalPart[] = [];
  for (const r of rows) {
    if (r.status === "done" && r.durationMs !== null) {
      const part = { seq: r.seq, start: msBytes(r.at), bytes: sizes.get(r.seq) ?? msBytes(r.durationMs) };
      parts.push(part);
      total = Math.max(total, part.start + part.bytes);
    } else total = Math.max(total, msBytes(r.at + (r.durationMs ?? nominalMs)));
  }
  return { parts, total };
}

/**
 * A runner's answer — or, the moment its step is stopped (its time limit, the switch, a deletion, the server
 * closing), a failure at once (#273 stage ④, PR #278 review r1 P1): a runner that ends late never holds the slot, the
 * passes or the clean-up; what it answers afterwards is dropped (its step folder is the sweep's to remove).
 */
export function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T | Fail> {
  const stopped: Fail = { ok: false, code: "audio_failed" };
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.resolve(stopped);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      work.catch(() => undefined);
      resolve(stopped);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** A piece's PCM file as the final pass looked at it: where, its size, and which file it is. */
type PcmFile = { path: string; size: number; dev: number; ino: number };

/** A plain PCM file's size and identity (opened no-follow, closed at once), or undefined when there is none. */
function probePcm(file: string): PcmFile | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    const st = fs.fstatSync(fd);
    return st.isFile() ? { path: file, size: st.size, dev: st.dev, ino: st.ino } : undefined;
  } catch {
    return undefined;
  } finally {
    fs.closeSync(fd);
  }
}

/** #286: all of `buf` written to `fd` (a short write goes on from where it stopped). Exported for the tests. */
export function writeAll(
  fd: number,
  buf: Buffer,
  write: (fd: number, b: Buffer, offset: number, length: number) => number = fs.writeSync,
): void {
  for (let at = 0; at < buf.length;) {
    const n = write(fd, buf, at, buf.length - at);
    if (n <= 0) throw new Error("short write");
    at += n;
  }
}

/** #286: a tail's WAV removed (true when it is gone). Never throws. */
function removeWav(file: string): boolean {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** The whole WAV is written, and each piece's PCM read, in blocks of this many bytes (never held whole — review R7). */
const WAV_BLOCK = 1024 * 1024;

/** Files of one meeting: its pieces as they came, and their decoded PCM. */
const pieceFile = (dir: string, seq: number) => path.join(dir, `piece-${seq}.webm`);
const pcmFile = (dir: string, seq: number) => path.join(dir, `pcm-${seq}.raw`);

/** An EBML variable-length number at `at`: its length and value (`id`: the marker bits kept, as element ids are). */
function vint(b: Buffer, at: number, id = false): { len: number; value: number } | undefined {
  const first = b[at];
  if (first === undefined || first === 0) return undefined;
  let len = 1;
  while (!(first & (0x80 >> (len - 1)))) len++;
  if (len > (id ? 4 : 8) || at + len > b.length) return undefined;
  let value = id ? first : first & (0xff >> len);
  for (let i = 1; i < len; i++) value = value * 256 + b[at + i]!;
  return { len, value };
}

/**
 * The file starts with an EBML header (`1A 45 DF A3`) whose `DocType` element (`42 82`) says `webm` — read as the
 * header's own elements (review r1 P2-4), not a search for the word. The whole header must be in `head`.
 */
export function isWebm(head: Buffer): boolean {
  if (head.length < 8 || head.readUInt32BE(0) !== 0x1a45dfa3) return false;
  const size = vint(head, 4);
  if (!size) return false;
  let p = 4 + size.len;
  const end = p + size.value;
  if (end > head.length) return false;
  while (p < end) {
    const id = vint(head, p, true);
    if (!id) return false;
    const sz = vint(head, p + id.len);
    if (!sz) return false;
    const data = p + id.len + sz.len;
    if (data + sz.value > end) return false;
    if (id.value === 0x4282)
      return head.toString("latin1", data, data + sz.value).replace(/\0+$/, "") === "webm";
    p = data + sz.value;
  }
  return false;
}

/** A plain folder (created owner-only when missing), never a link. */
function plainFolder(dir: string): boolean {
  let st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) {
    fs.mkdirSync(dir, { mode: 0o700 });
    st = fs.lstatSync(dir);
  }
  return !st.isSymbolicLink() && st.isDirectory();
}

/** A file's bytes through a no-follow open (undefined when it is not there). */
function readPlain(file: string): Buffer | undefined {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return undefined;
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export class MeetingService {
  readonly boot = crypto.randomBytes(6).toString("hex");
  private readonly limits: MeetingLimits;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  /**
   * The audio slot (one step at a time on the whole server): the step under way, if any. The passes (housekeeping,
   * the minutes, the clean-up) never wait for it (PR #278 review r2).
   */
  private slot: Promise<void> | undefined;
  private inPasses = false;
  /**
   * The start's own judgement is done (PR #278 review r2 P1): every meeting the last process left was read and handed
   * its end. Until then nothing of the normal work runs — no step, no housekeeping, no minutes — and the reading is
   * tried again on every pass.
   */
  private bootSettled = false;
  private started = false;
  private closed = false;
  /**
   * Per meeting, its last words not stored yet (`HOLD` characters as Whisper gave them, meetings/redact.ts) — in this
   * process's memory only, never logged; stored when the meeting ends or stops, lost with a restart.
   */
  private readonly held = new Map<string, Held>();
  /**
   * #297 (PR #346 r7): the segments a replacement took whole, by meeting and piece row — known from the replacement
   * itself (`storedSegments`), never from a text equal to the mask (a speaker's own words may begin with it). Held words
   * are never added to them. In memory, as the held words are; gone with them.
   */
  private readonly replaced = new Map<string, Map<string, Set<number>>>();
  /**
   * #465: the open meetings held in a `loud_room`, from their making to their end. In memory, as the held words are: only
   * the process that made a meeting transcribes it (a restart stops it).
   */
  private readonly loudRooms = new Set<string>();
  private readonly offRegistered: () => void;
  /**
   * The one ledger of ends asked for (PR #278 replan 2, RE1): every path that ends a meeting — a stop (the user's, the
   * page's, the switch, a permission taken back, a closed tab, a piece that failed, a registration whose write
   * failed), the switch off for a pass or minutes, the start's judgement — records its intent here **before** it
   * tries the write; the first intent for a meeting wins. A meeting in the ledger takes no other transition (no step,
   * no 회의 종료's end, no final pass, no minutes begun or judged); the first pass of every tick writes the ledger's ends
   * again and removes each once written. A restart loses the ledger: the start's judgement takes over (L3).
   */
  private readonly pendingEnds = new Map<string, Ends>();
  /**
   * The minutes runs this process began and has not judged, by meeting (RE2): the switch off stops them before reading
   * anything; a meeting's goes with its end and its deletion.
   */
  private readonly liveMinutes = new Map<string, string>();
  /** The step under way: its meeting and its stop. */
  private current: { meetingId: string; stop: AbortController; final: boolean } | undefined;
  /** The step folder of the step under way (the sweep leaves it). */
  private workdirNow: string | undefined;
  private sweepFailed = false;
  /**
   * Stage ④ (review R5): meetings whose final pass ran but whose result could not be written — `kept` is written again
   * on the next passes; Nemotron never runs again for them.
   */
  private readonly keptPending = new Set<string>();
  /**
   * Steps that ended without changing anything (PR #278 review r4 P2): not picked again — by any wake, a route's too —
   * before the next tick.
   */
  private readonly stale = new Set<string>();
  /** Pages following a meeting live (stage ③), oldest first — at most `MEETING_STREAMS_PER_MEETING` each. */
  private readonly followers = new Map<string, MeetingFollower[]>();
  /** A change told to a meeting's followers within 50 ms of the first one (one read for a burst). */
  private readonly toTell = new Map<string, NodeJS.Timeout>();
  /** 실시간 번역 (#287): its own jobs, apart from the audio slot and the conversation's runs. */
  private readonly translator: MeetingTranslator | undefined;

  // ---- #286: provisional lines (memory only, never stored or logged) ----
  /** Per recording meeting, its live tail (PCM since the last commit, its provisional lines). */
  private readonly liveTails = new Map<string, LiveTail>();
  /** The live frames' budgets (rates, concurrency, memory). */
  private readonly liveGate: LiveGate;
  private liveTimer: NodeJS.Timeout | undefined;
  /** The resident worker (one on the server) and its generation's folder (the sweep leaves it while it is there). */
  private liveWorker: LiveWorker | undefined;
  private liveDir: string | undefined;
  private liveGen = 0;
  /**
   * A worker being stopped: `liveStopped` once its stop answered (its exit seen or its deadline passed — the slot waits
   * for that), `liveStopping` until its exit was really seen (no next generation, its folder kept — PR #293 r1).
   */
  private liveStopped: Promise<void> | undefined;
  private liveStopping: Promise<void> | undefined;
  /** When confirmed work first came while a provisional step held the slot (logged when that work starts). */
  private liveYieldAt: number | undefined;
  /** Meetings whose provisional lines are off (`LIVE.maxFailures` in a row): their recording goes on. */
  private readonly liveOff = new Set<string>();
  /** The provisional step holding the slot, if any. */
  private liveRun: LiveRun | undefined;
  private liveReq = 0;
  /** The window the call under way holds (its bytes count against the live memory). */
  private liveCallBytes = 0;
  /** Tails' WAVs whose removal failed: removed again before the next call (PR #293 r4). */
  private readonly liveLeftWavs = new Set<string>();
  /**
   * #300 (A1): where a meeting's provisional translation may begin — its tail and the place in its stream heard when
   * translation was turned on, on again or its language changed: a line starting before it was shown already then
   * (never sent on that approval). A tail made after it: every line of it.
   */
  private readonly liveFrom = new Map<string, { tail: LiveTail; at: number }>();

  constructor(private readonly o: MeetingServiceOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...o.limits };
    this.now = o.now ?? Date.now;
    // Every live buffer, and the window a call holds (its copy, written to the WAV without another one — PR #293 r4).
    this.liveGate = new LiveGate(this.now, () => {
      let n = this.liveCallBytes;
      for (const t of this.liveTails.values()) n += t.bytes();
      return n;
    });
    o.conversations.onDeleted((c) => this.deleted(c));
    this.offRegistered = (o.registry ?? knownSecrets).onRegistered(() => this.registered());
    this.translator = o.translation
      ? new MeetingTranslator(
          {
            db: o.db,
            now: this.now,
            log: o.log,
            registry: o.registry ?? knownSecrets,
            get: (id) => this.get(id),
            boot: this.boot,
            lines: (id) => this.translationLines(id),
            liveSource: (id) => this.liveSource(id),
            fastCheck: (id, c) => this.fastCheck(id, c),
            fastChecks: (id, ps) => this.fastChecks(id, ps),
            enabled: () => o.switch.enabled(),
            active: (userId) => !o.active || o.active(userId),
            // Its meetings' own permission (a permission taken back stops the translation too — T4).
            allowed: (userId) => o.allowed(userId),
            halted: (id) => this.translationHalted(id),
            bootPending: () => this.bootPending(),
            bump: (id) => this.bump(id),
            changed: (id) => this.changed(id),
            cleanup: () => o.cleanup?.(),
          },
          o.translation,
        )
      : undefined;
  }

  /**
   * The start's judgement of the last process's meetings is still to come (PR #278 replan RP1, review r4 P1): their
   * list not read yet, or one of them whose end is not written yet. The one gate every route that changes a meeting
   * asks first (`ready()` in routes.ts) — 503 `meeting_unavailable`, nothing touched — and the state's own verdict.
   */
  bootPending(): boolean {
    return (
      this.started &&
      !this.closed &&
      (!this.bootSettled || [...this.pendingEnds.values()].some((e) => e.stop?.boot || e.finish?.boot))
    );
  }

  get pieceSeconds(): number {
    return this.limits.pieceSeconds;
  }

  enabled(): boolean {
    return this.o.switch.enabled();
  }

  /**
   * Turned off: every meeting with work left stops now (its step too) — review r1 P1-4; every live stream closes
   * (review R5: the switch is a setting, not a resource change `watchAccess` hears of).
   */
  setEnabled(on: boolean): void {
    this.o.switch.set(on);
    if (on) return;
    this.closeFollowers();
    // #287: every translation batch stopped (its answer never stored); no meeting is translated any more.
    // RB2: every meeting ever translated halted for good (whatever its minutes' state), then its work stopped.
    this.translator?.haltAll("meeting_switched_off");
    this.translator?.dropAll();
    // #286 (Q8): every provisional line and buffer gone, the worker stopped.
    this.liveGuard(() => this.liveDiscardAll());
    // RE2: before reading anything, the minutes runs this process began are stopped, and the step under way — so
    // nothing more is made while the switch is off, whatever the database answers next.
    for (const runId of this.liveMinutes.values()) void this.o.runs?.interrupt(runId).catch(() => undefined);
    if (this.current && !this.current.stop.signal.aborted) this.current.stop.abort();
    // While the start's judgement is pending only it touches a meeting (review r5 P1).
    if (this.bootPending()) return;
    // Then every listed meeting's end in the ledger first, then each written on its own (review r7, rule D): one that
    // fails never keeps the others from being recorded. A reading that fails is the next passes' (housekeep and
    // finalizeStep end every meeting while the switch is off).
    const ids: string[] = [];
    try {
      for (const m of this.working()) {
        this.requestEnd(m.conversationId, { kind: "stop", code: "meeting_switched_off" }, false);
        ids.push(m.conversationId);
      }
      for (const m of this.finalizing()) {
        this.requestFail(m, "meeting_switched_off", false);
        ids.push(m.conversationId);
      }
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.step_failed", { err: e });
    }
    for (const id of ids) this.applyEnd(id);
  }

  // ---- stage ③: reading it live (the stream, the tool, the turn's note) ----

  /**
   * Whether this reader may read this meeting now (review R4, lock L5) — the one check for the live stream, the tool
   * and the turn's note: the switch on, an active account, the conversation a meeting's and theirs, the meeting row
   * theirs, and no skill scope (a scheduled run). The local transcription permission is not asked: its owner reads
   * what was transcribed, as `GET …/transcript` lets them.
   */
  readableBy(r: MeetingReader): boolean {
    if (r.skills || !this.o.switch.enabled()) return false;
    if (this.o.active && !this.o.active(r.userId)) return false;
    const c = this.o.conversations.get(r.conversationId);
    if (!c || c.kind !== "meeting" || c.ownerId !== r.userId) return false;
    return this.get(r.conversationId)?.ownerId === r.userId;
  }

  /**
   * The whole state at one moment (review R1): the view and the whole transcript, masked at this read. `original`
   * (#287): without the translations — what the model reads (the tool, the turn's note) is the original only.
   * `provisional` (#286 stage 2 — the live stream only, never with `original`): the provisional text of a recording
   * meeting too (null: none) — its lines joined by `MEETING_PROVISIONAL_JOIN`, the one string the page draws (replan 3,
   * RT8) — masked by itself and after its held words (Q6), and last in the order shown (RC2).
   */
  snapshot(
    conversationId: string,
    o: { original?: boolean; provisional?: boolean } = {},
  ): MeetingStreamEvent | undefined {
    const view = this.view(conversationId);
    if (!view) return undefined;
    const withLines = o.provisional === true && !o.original;
    const live =
      withLines && view.status === "recording"
        ? this.provisionalLines(conversationId)
        : { lines: [], off: false, tail: undefined };
    const read = this.readTranscript(conversationId, undefined, {
      translations: !o.original,
      ...(withLines ? { provisional: meetingProvisionalText(live.lines), tail: live.tail } : {}),
    });
    if (!read) return undefined;
    // Off after too many failures (PR #293 r10): said so — the recording goes on. #300 (A4): its provisional
    // translation with it (masked in the order shown, right after it).
    const provisional = read.provisional
      ? { text: read.provisional, ...(read.translation ? { translation: read.translation } : {}) }
      : live.off
        ? { text: "", off: true }
        : null;
    return { view, transcript: read.transcript, ...(withLines ? { provisional } : {}) };
  }

  /**
   * The note at the end of this run's turn input (review R2), built right before the turn goes: undefined when the
   * reader is refused; a fixed line without a word of the meeting when the check or the read failed (logged
   * `meeting.context_failed`).
   */
  turnNote(r: MeetingReader & { runId?: string }): string | undefined {
    try {
      // Left out only when the reader is refused; a check that cannot be made is a failed read (review r1 P2).
      if (!this.readableBy(r)) return undefined;
      const snap = this.snapshot(r.conversationId, { original: true });
      if (!snap) throw new Error("meeting gone");
      return meetingNote(snap.view, snap.transcript);
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.context_failed", {
        userId: r.userId,
        conversationId: r.conversationId,
        ...(r.runId ? { runId: r.runId } : {}),
        meetingCode: "meeting_unavailable",
        err: e,
      });
      return MEETING_NOTE_FAILED;
    }
  }

  /** `meeting_transcript` (review R6): refused, a meaningless input, a failed read — each its fixed code. */
  readTool(
    r: MeetingReader,
    raw: Record<string, unknown>,
  ): MeetingToolAnswer | { ok: false; code: "meeting_not_available" | "meeting_unavailable" } {
    // The MCP server checked the shape (strict); taken field by field all the same.
    const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) ? v : undefined);
    const input: MeetingToolInput = {
      query: typeof raw.query === "string" ? raw.query : undefined,
      fromSec: num(raw.fromSec),
      toSec: num(raw.toSec),
      cursor: typeof raw.cursor === "string" ? raw.cursor : undefined,
      maxResults: num(raw.maxResults),
    };
    try {
      if (!this.readableBy(r)) return { ok: false, code: "meeting_not_available" };
    } catch {
      return { ok: false, code: "meeting_unavailable" };
    }
    let snap: MeetingStreamEvent | undefined;
    try {
      snap = this.snapshot(r.conversationId, { original: true });
    } catch {
      return { ok: false, code: "meeting_unavailable" };
    }
    if (!snap) return { ok: false, code: "meeting_not_available" };
    try {
      return answerMeetingTool(snap.view, snap.transcript, input);
    } catch {
      return { ok: false, code: "meeting_unavailable" };
    }
  }

  /**
   * A page follows this meeting live: told of changes (`push`), closed by the service (`close`). A fifth page closes
   * the oldest (`evicted`, review R5). Returns the unfollow.
   */
  follow(conversationId: string, f: MeetingFollower): () => void {
    const list = this.followers.get(conversationId) ?? [];
    this.followers.set(conversationId, list);
    list.push(f);
    while (list.length > MEETING_STREAMS_PER_MEETING) list.shift()!.close("evicted");
    return () => {
      const now = this.followers.get(conversationId);
      if (!now) return;
      const i = now.indexOf(f);
      if (i >= 0) now.splice(i, 1);
      if (!now.length) {
        this.followers.delete(conversationId);
        clearTimeout(this.toTell.get(conversationId));
        this.toTell.delete(conversationId);
      }
    };
  }

  /** Followers of this meeting (tests). */
  followerCount(conversationId: string): number {
    return this.followers.get(conversationId)?.length ?? 0;
  }

  /**
   * Something of this meeting may have changed (a commit): its followers read again within 50 ms — a latency aid
   * only; each stream also reads every 5 s and sends only what differs (lock L4).
   */
  private changed(conversationId: string): void {
    if (!this.followers.has(conversationId) || this.toTell.has(conversationId)) return;
    const t = setTimeout(() => {
      this.toTell.delete(conversationId);
      for (const f of [...(this.followers.get(conversationId) ?? [])]) {
        try {
          f.push();
        } catch {
          // one page's failure never stops the others
        }
      }
    }, 50);
    t.unref();
    this.toTell.set(conversationId, t);
  }

  /** Every follower of this meeting (or of all) closed, its pending notice cancelled. */
  private closeFollowers(conversationId?: string): void {
    const ids = conversationId === undefined ? [...this.followers.keys()] : [conversationId];
    for (const id of ids) {
      clearTimeout(this.toTell.get(id));
      this.toTell.delete(id);
      const list = this.followers.get(id) ?? [];
      this.followers.delete(id);
      for (const f of list) {
        try {
          f.close("gone");
        } catch {
          // closing one never stops the rest
        }
      }
    }
  }

  /** Why this user cannot start a meeting now, or undefined. */
  refusal(userId: string): MeetingCode | undefined {
    if (!this.o.switch.enabled()) return "meeting_disabled";
    if (!this.o.allowed(userId)) return "meeting_not_allowed";
    if (!this.started || this.closed || this.o.state().state !== "available") return "meeting_unavailable";
    return undefined;
  }

  state(userId: string, settings: ChatSettings | null = null): MeetingsState {
    // The same verdict as the routes': the start's judgement first, then this user's refusal.
    const reason = this.bootPending() ? "meeting_unavailable" : (this.refusal(userId) ?? null);
    const open = this.o.db
      .select({ id: meetings.conversationId })
      .from(meetings)
      .where(and(eq(meetings.ownerId, userId), inArray(meetings.status, [...OPEN])))
      .get();
    return {
      enabled: reason === null,
      reason,
      pieceSeconds: this.limits.pieceSeconds,
      maxSeconds: MEETING_LIMITS.maxSeconds,
      open: open ? { conversationId: open.id } : null,
      // #287: whether a Claude meeting of this user could be translated (the page's choice; checked again at the start).
      translation: this.translator?.accessView(userId, settings) ?? {
        available: false,
        reason: "meeting_translation_unavailable",
      },
    };
  }

  /** #287 (PR #289 r2): whether a meeting with these run settings (the chip's choice) could be translated. */
  translationAccess(userId: string, settings: ChatSettings | null): MeetingTranslationAccess {
    return (
      this.translator?.accessView(userId, settings) ?? {
        available: false,
        reason: "meeting_translation_unavailable",
      }
    );
  }

  /**
   * #287: why this user's meeting with these run settings cannot be translated (a fixed code), or undefined. Without
   * the translation's dependencies: never available.
   */
  translationRefusal(userId: string, settings: ChatSettings | null): MeetingCode | undefined {
    const p = this.translationPin(userId, { settings });
    return "code" in p ? p.code : undefined;
  }

  /**
   * #287 (PR #289 RF1): the pin given when translation is turned on — the Claude connection the meeting's settings
   * select now (its conversation's, else the start settings, or the settings it is about to be made with) and its
   * credential version, with Haiku allowed there and no limit — or why it cannot be turned on.
   */
  private translationPin(
    userId: string,
    where: { conversationId?: string; settings?: ChatSettings | null },
  ): Approval | { code: MeetingCode } {
    if (!this.translator) return { code: "meeting_translation_unavailable" };
    try {
      const a = this.translator.access(userId, where);
      return a.ok
        ? { connectionId: a.connectionId, credentialVersion: a.connectionVersion }
        : { code: a.code };
    } catch {
      return { code: "meeting_translation_unavailable" };
    }
  }

  get(conversationId: string): MeetingRow | undefined {
    return this.o.db.select().from(meetings).where(eq(meetings.conversationId, conversationId)).get();
  }

  /**
   * The meeting conversation — a new one, or (#724) `into`, one its owner already has — with its card and its row, in
   * one transaction: refused, nothing is changed. The token goes to the recording tab only.
   */
  create(
    userId: string,
    start: { settings: ChatSettings | null; fallback: boolean; limitedUntil?: number | undefined },
    langs: {
      sourceLang?: MeetingSourceLang | undefined;
      targetLang?: MeetingTargetLang | null | undefined;
      place?: MeetingPlace | undefined;
      /** #724, with `into`: 공용으로 쓰기 as the page that asks shows it. */
      useShared?: boolean | null | undefined;
    } = {},
    into?: string,
  ): { conversation: ConversationRow; meeting: MeetingRow; token: string } {
    const no = this.refusal(userId);
    if (no) throw new MeetingRefusal(no, no === "meeting_unavailable" ? 503 : 403);
    const sourceLang = langs.sourceLang ?? "ko";
    const targetLang = langs.targetLang ?? null;
    // #287 (확정 사항 1): translation asked for only where it can run — the meeting's Claude connection and Haiku;
    // that connection is pinned (P1): every batch goes on it or not at all.
    let pin: Approval | undefined;
    if (targetLang !== null) {
      if (into !== undefined && langs.useShared !== (start.settings?.useShared ?? null))
        throw new MeetingRefusal("meeting_connection_changed", 409);
      const p = this.translationPin(userId, { settings: start.settings });
      if ("code" in p) throw new MeetingRefusal(p.code, 409);
      pin = p;
    }
    if ((this.o.freeBytes ?? freeBytes)(this.o.dataDir) < this.limits.createFreeBytes)
      throw new MeetingRefusal("meeting_disk_full", 507);
    const token = crypto.randomBytes(24).toString("base64url");
    const t = this.now();
    const made = this.o.db.$client
      .transaction(() => {
        const open = this.o.db
          .select({ id: meetings.conversationId, ownerId: meetings.ownerId })
          .from(meetings)
          .where(inArray(meetings.status, [...OPEN]))
          .all();
        const mine = open.find((m) => m.ownerId === userId);
        if (mine) throw new MeetingRefusal("meeting_open", 409, { conversationId: mine.id });
        if (open.length) throw new MeetingRefusal("meeting_busy", 409);
        const name = `회의 ${TITLE_TIME.format(t)}`;
        const conversation =
          into !== undefined
            ? this.take(into, userId)
            : this.o.conversations.create(userId, {
                title: name,
                kind: "meeting",
                settings: start.settings,
                fallback: start.fallback,
                limitedUntil: start.limitedUntil,
              });
        // Its card (#724): an answer's place, so an older version shows one plain line there and the title stays.
        this.o.conversations.append(conversation.id, {
          id: meetingCardId(conversation.id),
          role: "assistant",
          parts: [{ type: "text", text: name }],
        });
        const meeting: MeetingRow = {
          conversationId: conversation.id,
          ownerId: userId,
          status: "recording",
          recorderSession: sha(token),
          startedAt: t,
          endedAt: null,
          recordedMs: 0,
          expectedLastSeq: null,
          finishRequestedAt: null,
          lastPieceAt: t,
          transcriptVersion: 0,
          liveSpeakers: null,
          finalPass: null,
          minutesAttempt: 0,
          minutesRunId: null,
          minutesArtifactId: null,
          finalFileId: null,
          errorCode: null,
          boot: this.boot,
          createdAt: t,
          updatedAt: t,
          sourceLang,
          targetLang,
          translationPinned: pin !== undefined,
          translationConnectionId: pin?.connectionId ?? null,
          translationCredentialVersion: pin?.credentialVersion ?? null,
          translationHalted: null,
        };
        this.o.db.insert(meetings).values(meeting).run();
        // The target from the first line on (T5).
        if (targetLang !== null)
          this.o.db
            .insert(meetingTranslationTargets)
            .values({
              meetingId: conversation.id,
              fromSeq: 0,
              fromIndex: 0,
              targetLang,
              // Its lines go where the approval given now says, or not at all (PR #289 RA2).
              connectionId: pin?.connectionId ?? null,
              credentialVersion: pin?.credentialVersion ?? null,
              createdAt: t,
            })
            .run();
        return { conversation, meeting };
      })
      .immediate();
    if (langs.place === "loud_room") this.loudRooms.add(made.conversation.id);
    if (targetLang !== null) this.translator?.activate(made.conversation.id);
    logEvent(this.o.log, "info", "meeting.started", { userId, conversationId: made.conversation.id });
    return { ...made, token };
  }

  /** #724: the conversation a meeting starts in, made the meeting's — inside the start's transaction; or why not. */
  private take(id: string, userId: string): ConversationRow {
    const c = this.o.conversations.get(id);
    if (!c || c.ownerId !== userId) throw new MeetingRefusal("not_found", 404);
    if (c.kind === "meeting") throw new MeetingRefusal("meeting_here_already", 409);
    if (c.kind !== "normal") throw new MeetingRefusal("meeting_not_here", 409);
    if (this.o.runs?.active(id)) throw new MeetingRefusal("meeting_reply_running", 409);
    // Shared with the family, it or a document of it, in any way.
    if (new ShareStore(this.o.db).activeInConversation(id).length)
      throw new MeetingRefusal("meeting_shared_here", 409);
    if (!this.o.conversations.becomeMeeting(id)) throw new MeetingRefusal("meeting_not_here", 409);
    return this.o.conversations.get(id)!;
  }

  /**
   * A meeting conversation whose recording is already over (`stopped`, nothing to transcribe — or, stage ④, `failed`
   * minutes with provisional speakers) — the permission tests' fixture, and a record for tests of the reads. Its
   * conversation's id.
   */
  recordStopped(userId: string, end: "stopped" | "failed" = "stopped"): string {
    const t = this.now();
    return this.o.db.$client.transaction(() => {
      const c = this.o.conversations.create(userId, { title: "회의", kind: "meeting" });
      this.o.db
        .insert(meetings)
        .values({
          conversationId: c.id,
          ownerId: userId,
          status: end,
          recorderSession: sha(crypto.randomBytes(24).toString("base64url")),
          startedAt: t,
          endedAt: t,
          lastPieceAt: t,
          errorCode: end === "stopped" ? "meeting_stopped_by_user" : "meeting_minutes_failed",
          ...(end === "failed" ? { finalPass: "kept" as const } : {}),
          boot: this.boot,
          createdAt: t,
          updatedAt: t,
        })
        .run();
      return c.id;
    })();
  }

  pieces(conversationId: string): PieceRow[] {
    return this.o.db
      .select()
      .from(meetingPieces)
      .where(eq(meetingPieces.meetingId, conversationId))
      .orderBy(asc(meetingPieces.seq))
      .all();
  }

  /** The pieces in order with their start on the meeting's timeline (a piece without a length counts as nominal). */
  private placed(rows: readonly PieceRow[]): Placed[] {
    let at = 0;
    let expect = 1;
    const out: Placed[] = [];
    for (const r of rows) {
      // A hole in the numbers: nominal pieces in between.
      at += Math.max(0, r.seq - expect) * this.limits.pieceSeconds * 1000;
      const start = r.offsetMs ?? at;
      out.push({ ...r, at: start });
      at = start + (r.durationMs ?? this.limits.pieceSeconds * 1000);
      expect = r.seq + 1;
    }
    return out;
  }

  view(conversationId: string): MeetingView | undefined {
    const m = this.get(conversationId);
    if (!m) return undefined;
    const rows = this.placed(this.pieces(conversationId));
    const count = (...s: MeetingPieceStatus[]) => rows.filter((r) => s.includes(r.status)).length;
    const open = (OPEN as readonly string[]).includes(m.status);
    const left = this.remaining(m, rows);
    // Transcribed without a hole from the start: up to the first piece that is not done (missing, failed, still
    // waiting) — review r1 P2-1. A done piece counts to its cut (its tail is the next one's, or still to come).
    let until = 0;
    for (const [i, r] of rows.entries()) {
      if (r.seq !== i + 1 || r.status !== "done") break;
      until = r.at + (r.cutMs ?? r.durationMs ?? 0);
    }
    return {
      conversationId: m.conversationId,
      status: m.status,
      startedAt: m.startedAt,
      endedAt: m.endedAt,
      // Once the recording is closed: its start plus what was recorded (the pieces' decoded length) — not when 회의 종료
      // arrived, which waits for the last upload (review r5).
      recordingEndedAt: m.status === "recording" ? null : m.startedAt + m.recordedMs,
      recordedSeconds: Math.round(m.recordedMs / 100) / 10,
      // Final once nothing more can be added to it: closed, nothing still to arrive, every piece decoded (or missing
      // / failed) — speaker steps may still run (review r8).
      lengthFinal:
        m.status !== "recording" &&
        (!open ||
          (m.expectedLastSeq !== null &&
            left.waiting === 0 &&
            rows.every((r) => r.durationMs !== null || r.status === "missing" || r.status === "failed"))),
      expectedLastSeq: m.expectedLastSeq,
      pieces: {
        received: rows.filter((r) => r.sha256 !== null).length,
        done: count("done"),
        failed: count("failed"),
        missing: count("missing"),
        // From the one `remaining` reading: steps left to run, and apart, pieces still to arrive (review r4).
        pending: open ? left.steps : 0,
        waiting: open ? left.waiting : 0,
      },
      transcribedUntilMs: until,
      version: m.transcriptVersion,
      errorCode: m.errorCode,
      finalPass: m.finalPass,
      minutes: { runId: m.minutesRunId, artifactId: m.minutesArtifactId, attempt: m.minutesAttempt },
      translation: {
        sourceLang: m.sourceLang,
        targetLang: m.targetLang ?? null,
        ...(this.translator?.meetingAccessView(m) ?? {
          available: false,
          reason: "meeting_translation_unavailable",
        }),
        active: this.translator?.isActive(conversationId) ?? false,
      },
      names: this.names(conversationId),
    };
  }

  /** #660: the names to show (`namesShown`), masked at this read too — found ones against the words as masked now. */
  private names(conversationId: string): SetName[] {
    const t = meetingSpeakerNames;
    const rows = this.o.db
      .select({ speaker: t.speaker, name: t.name, line: t.line })
      .from(t)
      .where(eq(t.meetingId, conversationId))
      .orderBy(asc(t.speaker))
      .all()
      .map((r) => ({ ...r, name: this.scrubbed(r.name) }));
    return namesShown(rows, rows.some((r) => r.line !== null) ? this.originalLines(conversationId) : []);
  }

  /** The transcript's lines as the model reads them (masked, without translations or names). */
  private originalLines(conversationId: string): MeetingLine[] {
    const t = this.transcript(conversationId, undefined, { translations: false });
    return t ? meetingLines(t) : [];
  }

  /**
   * `meeting_speaker_names` (#660): what the minutes run offers, checked (`checkNames`) and stored in one transaction
   * in place of all it found before — only while this run writes the minutes. The answer: what the minutes call each
   * speaker, never why a name was left out.
   */
  nameTool(
    r: MeetingReader & { runId: string },
    raw: Record<string, unknown>,
  ):
    | { ok: true; output: { names: string }; count: number }
    | { ok: false; code: "meeting_names_closed" | "meeting_unavailable" } {
    const id = r.conversationId;
    const t = meetingSpeakerNames;
    // The MCP server checked the shape (strict). The one place the tool's numbers (from 1) become the stored ones.
    const offered = (raw.speakers as OfferedName[]).map((s) => ({ ...s, speaker: s.speaker - 1 }));
    try {
      let lines: MeetingLine[] = [];
      const count = this.o.db.$client
        .transaction(() => {
          const m = this.readableBy(r) ? this.get(id) : undefined;
          if (m?.status !== "finalizing" || m.minutesRunId !== r.runId) return undefined;
          lines = this.originalLines(id);
          this.forgetFound(id);
          const written = this.o.db.select({ speaker: t.speaker }).from(t).where(eq(t.meetingId, id)).all();
          const names = checkNames(lines, offered, new Set(written.map((w) => w.speaker)));
          for (const n of names)
            this.o.db
              .insert(t)
              .values({ ...n, meetingId: id, name: this.scrubbed(n.name), updatedAt: this.now() })
              .run();
          return names.length;
        })
        .immediate();
      if (count === undefined) return { ok: false, code: "meeting_names_closed" };
      this.changed(id);
      const shown = new Map(this.names(id).map((n) => [n.speaker, n]));
      const speakers = new Set(lines.map((l) => (l.kind === "speech" ? l.speaker : null)));
      const said = [...speakers]
        .filter((s) => s !== null)
        .sort((a, b) => a - b)
        .map((s) => {
          const n = shown.get(s);
          return `${meetingSpeaker(s)} → ${n?.name ? meetingNameShown(n) : meetingSpeaker(s)}`;
        });
      const names = frameExternal({ source: "meeting_speaker_names", content: said.join("\n") });
      return { ok: true, output: { names }, count };
    } catch {
      return { ok: false, code: "meeting_unavailable" };
    }
  }

  /** The names found in the conversation go; the written ones and the numbers its owner cleared stay. */
  private forgetFound(conversationId: string): void {
    const t = meetingSpeakerNames;
    this.o.db
      .delete(t)
      .where(and(eq(t.meetingId, conversationId), isNotNull(t.line)))
      .run();
  }

  private scrubbed(text: string): string {
    return scrubKnown(text, { registry: this.o.registry ?? knownSecrets });
  }

  /**
   * #660: one speaker's name as its owner writes it ("": none) — only once the meeting is over: its numbers no longer
   * change (a stopped, failed or finished meeting never gets another final pass) and no minutes are being written —
   * and only for the transcript its page shows: a number seen before the final pass may be another person's now.
   */
  setName(conversationId: string, input: { speaker: number; name: string; version: number }): void {
    const { speaker } = input;
    const name = meetingNameOf(input.name);
    if (name === null) throw new MeetingRefusal("meeting_name_invalid", 400);
    this.o.db.$client
      .transaction(() => {
        const m = this.get(conversationId);
        if (!m) throw new MeetingRefusal("not_found", 404);
        if (!MEETING_CLOSED.has(m.status)) throw new MeetingRefusal("meeting_names_closed", 409);
        if (m.transcriptVersion !== input.version) throw new MeetingRefusal("meeting_names_stale", 409);
        if (!this.pieces(conversationId).some((p) => p.segments?.some((s) => s.speaker === speaker)))
          throw new MeetingRefusal("meeting_name_invalid", 400);
        const set = { name: this.scrubbed(name), line: null, updatedAt: this.now() };
        this.o.db
          .insert(meetingSpeakerNames)
          .values({ meetingId: conversationId, speaker, ...set })
          .onConflictDoUpdate({ target: [meetingSpeakerNames.meetingId, meetingSpeakerNames.speaker], set })
          .run();
      })
      .immediate();
    this.changed(conversationId);
  }

  /**
   * The pieces changed after `since` (all without it). The words are scrubbed again as one text in order — a
   * secret registered after they were stored, or said across two pieces, never leaves.
   */
  transcript(
    conversationId: string,
    since?: number,
    o: { translations?: boolean } = {},
  ): MeetingTranscript | undefined {
    return this.readTranscript(conversationId, since, o)?.transcript;
  }

  /**
   * `transcript`, and the provisional text given (the live stream's only, #286 stage 2) as it is shown: masked by itself
   * and after the held words (Q6, replan 3 RT8 — `maskHeldAndShown`), cut to its limit, then last in the shown order's
   * one mask (RC2). None given: none, and the transcript exactly as without it.
   */
  private readTranscript(
    conversationId: string,
    since: number | undefined,
    o: {
      translations?: boolean;
      provisional?: string;
      /** #300 (A4): the live tail the provisional text is of (its translation shown only beside it). */
      tail?: LiveTail | undefined;
      /** #300 (RQ2): judge these cells on the page as it is now instead of returning it (`fastCheck`); `ps`: many spans
       * of the provisional text on this one read (`fastChecks`). */
      check?: FastCheck & { ps?: readonly (readonly [number, number])[] };
    },
  ):
    | {
        transcript: MeetingTranscript;
        provisional: string;
        translation: string;
        verdict?: FastVerdict;
        verdicts?: FastVerdict[];
      }
    | undefined {
    // Every other read masks the held words as the stream does (PR #293 r14): after the provisional text there is now
    // (never returned) — so a read of its own beside a snapshot never shows a held word the stream hid with it.
    const shownText = o.provisional;
    const maskWith =
      shownText ??
      (this.liveTails.size ? meetingProvisionalText(this.provisionalLines(conversationId).lines) : "");
    const read = this.readMasked(conversationId, maskWith);
    if (!read) return undefined;
    const { m, rows, clean, liveTail } = read;
    let provisional = shownText === undefined ? "" : read.provisional;
    // #300 (A4): the provisional translation — the live stream's only, beside its provisional text, while its window
    // is still clean and what it translated still reads the same (`liveShown`).
    let translation = o.check
      ? (o.check.translation ?? "")
      : provisional && o.translations !== false && this.translator && o.tail
        ? (this.translator.liveShown(conversationId, o.tail) ?? "")
        : "";
    // #287: each line's translation (a display field — the page's only).
    const shown =
      o.translations !== false && this.translator
        ? this.translator.display(m, this.linesOf(m, rows, clean, liveTail))
        : undefined;
    let i = 0;
    const pieces = rows.map((r) => ({
      seq: r.seq,
      status: r.status,
      version: r.version,
      errorCode: r.errorCode,
      segments: (r.segments ?? []).map((s, index) => {
        const translation = r.status === "done" ? shown?.get(`${r.seq}.${index}`) : undefined;
        return {
          startMs: s.start,
          endMs: s.end,
          text: clean[i++]!,
          speaker: s.speaker,
          ...(translation ? { translation } : {}),
        };
      }),
    }));
    // RE1: a meeting ever translated is read whole — `?since=` ignored (masking in the order shown crosses pieces:
    // no version kept per piece could say which ones a new mask falls on). Never translated: incremental (RB4).
    const whole = m.translationPinned || m.targetLang !== null;
    const returned = pieces
      .filter((p) => whole || since === undefined || p.version > since)
      .map(({ version: _v, ...p }) => {
        void _v;
        return p;
      });
    // RB4, RC2: what is returned, masked as it is returned and in the order it is shown — each line's words, its held
    // words, then its translation — joined as one text, masked once, the ranges mapped back to each field: pieces left
    // out by `since` never let two returned texts complete a known value, and a value split between a line's end and
    // its translation's start (or the next line's) is found whole.
    const slots: {
      seq: number;
      index: number;
      kind: number;
      get: () => string;
      set: (t: string) => void;
    }[] = [];
    for (const p of returned)
      p.segments.forEach((x, index) => {
        slots.push({ seq: p.seq, index, kind: 0, get: () => x.text, set: (t) => (x.text = t) });
        const tr = x.translation;
        if (tr && "text" in tr)
          slots.push({ seq: p.seq, index, kind: 2, get: () => tr.text, set: (t) => (tr.text = t) });
      });
    for (const l of liveTail)
      slots.push({ seq: l.seq, index: l.index, kind: 1, get: () => l.text, set: (t) => (l.text = t) });
    // #286 stage 2: the provisional text is shown after everything confirmed — last; #300 (A4): its translation right
    // after it (one mask in the order shown: a value split between them is found whole).
    if (provisional)
      slots.push({ seq: Infinity, index: 0, kind: 3, get: () => provisional, set: (t) => (provisional = t) });
    if (provisional && translation)
      slots.push({ seq: Infinity, index: 0, kind: 4, get: () => translation, set: (t) => (translation = t) });
    slots.sort((a, b) => a.seq - b.seq || a.index - b.index || a.kind - b.kind);
    if (o.check) {
      const c = o.check;
      // Prepared once for every span asked about (PR #302 r18: an adoption's sentence spans judged on one read): the
      // cells, the page's own masking of them, the cells beside, the joined forms with their masking and safe end.
      const texts = slots.map((x) => x.get());
      const reg = this.o.registry ?? knownSecrets;
      let shownNow: string[] | undefined;
      const shown = () => (shownNow ??= maskReturned(texts, reg));
      const esc = (t: string) => JSON.stringify(t).slice(1, -1);
      const wholes = new Map<number, boolean>();
      const whole = (n: number) => {
        let w = wholes.get(n);
        if (w === undefined) {
          const t = texts[n]!;
          w =
            knownMasks(t, { all: true, registry: reg }).length > 0 ||
            knownMasks(esc(t), { all: true, registry: reg }).length > 0;
          wholes.set(n, w);
        }
        return w;
      };
      const at = (kind: number) => slots.findIndex((x) => x.kind === kind);
      const k4 = at(4);
      let all: PreparedCells | undefined;
      let but4: PreparedCells | undefined;
      const verdictOf = (q: {
        p?: readonly [number, number] | undefined;
        translation?: string | undefined;
      }): FastVerdict => {
        // What is judged of the provisional text, or after it, must be shown as it was said (not masked, not cut).
        if ((q.p || q.translation) && provisional !== (o.provisional ?? "")) return "dirty";
        const marks = slots.map((x): readonly [number, number] | undefined => {
          if (x.kind === 3 && q.p) return q.p;
          if (x.kind === 4) return [0, x.get().length];
          return undefined;
        });
        // Every cell asked about is on the page (its slot there, the span inside it) — else not clean (PR #302 r16).
        if (q.p && (at(3) < 0 || texts[at(3)]!.length < q.p[1])) return "dirty";
        if (q.translation && k4 < 0) return "dirty";
        // The page's own masking first (`maskReturned`, as it is shown): a cell of what is marked masked — dirty; then
        // what it cannot see (JSON forms, a beginning at an end) by `judgePrepared`.
        if (marks.some((mk, i) => mk && shown()[i] !== texts[i])) return "dirty";
        // The cells right beside them (the held words before the provisional text, …): a known value whole there, raw
        // or as the stream writes it — dirty too (PR #302 r11); a beginning at the page's end stays a hold.
        // A cell beside them a masking hides something of — this read's display masking (`shownNow`: every cell a range
        // touches, not only the one its marker is in), the held words' own (`touched`: a range from the line's stored
        // words, its marker there), or one before (a `[숨김]` in it): dirty too (PR #302 r12, r13).
        const hidden = (n: number) =>
          shown()[n] !== texts[n] ||
          read.touched.has(`${slots[n]!.kind}:${slots[n]!.seq}.${slots[n]!.index}`) ||
          texts[n]!.includes(KNOWN_PLACEHOLDER);
        for (const [i, mk] of marks.entries())
          if (mk)
            for (const n of [i - 1, i + 1])
              if (n >= 0 && n < texts.length && !marks[n] && (whole(n) || hidden(n))) return "dirty";
        const first = judgePrepared((all ??= prepareCells(texts, reg)), marks);
        // With the translation in its slot, and without it (the page then ends with the provisional text).
        if (first === "dirty" || k4 < 0) return first;
        const second = judgePrepared(
          (but4 ??= prepareCells(
            texts.filter((_, i) => i !== k4),
            reg,
          )),
          marks.filter((_, i) => i !== k4),
        );
        return second === "dirty" ? "dirty" : first === "hold" || second === "hold" ? "hold" : "clean";
      };
      return {
        transcript: { version: m.transcriptVersion, liveTail, pieces: [] },
        provisional,
        translation,
        ...(c.ps ? { verdicts: c.ps.map((p) => verdictOf({ p })) } : { verdict: verdictOf(c) }),
      };
    }
    const shownTexts = maskReturned(
      slots.map((x) => x.get()),
      this.o.registry ?? knownSecrets,
    );
    slots.forEach((x, k) => x.set(shownTexts[k]!));
    return {
      transcript: { version: m.transcriptVersion, liveTail, pieces: returned },
      provisional,
      translation,
    };
  }

  /**
   * The stored words and the held ones masked as one text at this read — (c) of meetings/redact.ts: a database step
   * that failed or is still to come never shows anything plain. The held words with the segment each belongs to.
   */
  private readMasked(
    conversationId: string,
    provisional = "",
  ):
    | {
        m: MeetingRow;
        rows: PieceRow[];
        clean: string[];
        liveTail: { seq: number; index: number; text: string }[];
        provisional: string;
        /**
         * #300 (PR #302 r13): the cells this read's masking hid something of (`0:seq.index` a stored segment's words,
         * `1:seq.index` its held words) — a range that began in a cell before them too (the marker is only there).
         */
        touched: Set<string>;
      }
    | undefined {
    const m = this.get(conversationId);
    if (!m) return undefined;
    const rows = this.pieces(conversationId);
    const all: Segment[] = rows.flatMap((r) => r.segments ?? []);
    const masked = maskMeeting(
      all.map((s) => s.text),
      this.held.get(conversationId),
    );
    // The held words (not stored yet), masked at this read, with the segment each belongs to (unversioned). With the
    // provisional text (#286 stage 2 — the one string the page draws, as it is: replan 3, RT8): `knownMasks` on it
    // alone and on the held words' raw text followed by it (Q6), nothing else (`maskHeldAndShown`); then cut to its
    // limit.
    const registry = this.o.registry ?? knownSecrets;
    let rendered: Write[];
    let shown = "";
    if (provisional) {
      const r = maskHeldAndShown(masked.held, provisional, registry);
      rendered = r.held;
      shown = cutShown(r.shown);
    } else rendered = renderHeld(masked.held);
    const seqOf = new Map(rows.map((r) => [r.id, r.seq]));
    const liveTail = rendered.flatMap((w) =>
      seqOf.has(w.rowId) ? [{ seq: seqOf.get(w.rowId)!, index: w.index, text: w.text }] : [],
    );
    const touched = new Set<string>();
    rendered.forEach((w, i) => {
      if (seqOf.has(w.rowId) && w.text !== masked.held?.parts[i]?.raw)
        touched.add(`1:${seqOf.get(w.rowId)!}.${w.index}`);
    });
    let k = 0;
    for (const r of rows)
      for (const [index] of (r.segments ?? []).entries()) {
        if (masked.stored[k] !== all[k]!.text) touched.add(`0:${r.seq}.${index}`);
        k++;
      }
    return {
      m,
      rows,
      clean: masked.stored,
      liveTail,
      provisional: shown,
      touched,
    };
  }

  /**
   * #287: the lines as the translator reads them (the page's speech lines — `meetingLines`' — in order): masked at
   * this read, whether any of their words is still held, their language.
   */
  private linesOf(
    m: MeetingRow,
    rows: readonly PieceRow[],
    clean: readonly string[],
    liveTail: readonly { seq: number; index: number; text: string }[],
  ): TranslationLine[] {
    const held = new Map(liveTail.map((l) => [`${l.seq}.${l.index}`, l.text]));
    const out: TranslationLine[] = [];
    let i = 0;
    for (const r of rows)
      for (const [index, s] of (r.segments ?? []).entries()) {
        const stored = clean[i++]!;
        if (r.status !== "done") continue;
        const tail = held.get(`${r.seq}.${index}`);
        const text = stored + (tail ?? "");
        if (!text) continue;
        out.push({
          seq: r.seq,
          index,
          text,
          released: tail === undefined,
          lang: m.sourceLang === "auto" ? (s.lang ?? null) : m.sourceLang,
        });
      }
    return out;
  }

  /** #287: the translator's read of a meeting's lines now (undefined: gone). */
  private translationLines(conversationId: string): TranslationLine[] | undefined {
    const read = this.readMasked(conversationId);
    return read && this.linesOf(read.m, read.rows, read.clean, read.liveTail);
  }

  /** #300 (RQ2): the provisional translation's one check — the page as the stream shows it now (`readTranscript`). */
  /**
   * #300 (PR #302 r18): many spans of the provisional text judged on one read of the page (an adoption's sentence
   * spans) — as `fastCheck` for each, failing closed the same way (`unread` for all).
   */
  private fastChecks(conversationId: string, ps: readonly (readonly [number, number])[]): FastAnswer[] {
    if (!ps.length) return [];
    try {
      const tail = this.liveTails.get(conversationId);
      const live = this.provisionalLines(conversationId);
      if (!tail || live.tail !== tail || !live.lines.length) return ps.map(() => "unread");
      const provisional = meetingProvisionalText(live.lines);
      const inside = (p: readonly [number, number]) =>
        p[0] >= 0 && p[0] <= p[1] && p[1] <= provisional.length;
      const r = this.readTranscript(conversationId, undefined, { provisional, tail, check: { ps } });
      if (!r?.verdicts) return ps.map(() => "unread");
      return ps.map((p, k) => (inside(p) ? r.verdicts![k]! : "dirty"));
    } catch {
      return ps.map(() => "unread");
    }
  }

  private fastCheck(conversationId: string, c: FastCheck): FastAnswer {
    // Fails closed (PR #302 r16, r17): a page it cannot read — the meeting's state unread (`provisionalLines` then gives
    // none), another tail, an exception — is `unread` (never clean; an adoption under way fails on it); what is judged
    // must be on it.
    try {
      const tail = this.liveTails.get(conversationId);
      const live = this.provisionalLines(conversationId);
      if ((c.p || c.translation) && (!tail || live.tail !== tail || !live.lines.length)) return "unread";
      const provisional = tail ? meetingProvisionalText(live.lines) : "";
      if (c.p && !(c.p[0] >= 0 && c.p[0] <= c.p[1] && c.p[1] <= provisional.length)) return "dirty";
      return (
        this.readTranscript(conversationId, undefined, { provisional, tail, check: c })?.verdict ?? "unread"
      );
    } catch {
      return "unread";
    }
  }

  /**
   * #300 (A1): a recording meeting's provisional text as Whisper gave it (raw, never sent — the translator sends only
   * a clean span of it): the whole joined text, where its translation may begin and where the last answer's own lines
   * begin (`from`, `observed` — its offsets), the held words' raw text before it, its tail and generation.
   */
  private liveSource(conversationId: string):
    | {
        full: string;
        from: number;
        observed: number;
        held: string;
        tail: LiveTail;
        gen: number;
        cut?: boolean;
      }
    | undefined {
    const live = this.provisionalLines(conversationId);
    if (!live.tail || !live.lines.length) return undefined;
    const full = meetingProvisionalText(live.lines);
    const held = (this.held.get(conversationId)?.parts ?? []).map((p) => p.raw).join("");
    const src = { full, from: live.from, observed: live.observed, held, tail: live.tail, gen: live.tail.gen };
    // Cut on the page (its newest words only): what is shown is not what it is — flagged (PR #302 r5): never
    // translated.
    return full.length > MEETING_LIMITS.segmentChars ? { ...src, cut: true } : src;
  }

  /**
   * #287 (확정 사항 3, T5): the translation target from the next line on (null: off) — recording or finishing only;
   * a target only where translation can run (the meeting's Claude connection and Haiku). The server's boundary is the
   * first line that does not exist yet: every line shown now (its held words too) keeps the target it had.
   */
  setTranslation(conversationId: string, targetLang: MeetingTargetLang | null): MeetingView {
    const before = this.get(conversationId);
    if (!before) throw new MeetingRefusal("not_found", 404);
    // Checked first (RF2 — written when it finds a halt). Halted — for good in this meeting, whatever the reason
    // (RC1): refused; a new meeting translates again.
    try {
      this.translator?.evaluate(before, { apply: true });
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.translation_failed", { conversationId, err: e });
    }
    const now0 = this.get(conversationId) ?? before;
    const halted = !!this.translator?.isHalted(now0);
    // Turned on from off (its owner's own off — not a halt): the Claude connection its settings select now is pinned
    // (RF1), for the lines from here on. Another target while on: the same pin.
    let pin: Approval | undefined;
    let keep: Approval = { connectionId: null, credentialVersion: null };
    if (targetLang !== null && !halted) {
      if (this.translator?.isOn(now0))
        keep = {
          connectionId: now0.translationConnectionId,
          credentialVersion: now0.translationCredentialVersion,
        };
      else {
        const p = this.translationPin(before.ownerId, { conversationId });
        if ("code" in p) throw new MeetingRefusal(p.code, 409);
        pin = p;
      }
    }
    const approval = targetLang === null ? { connectionId: null, credentialVersion: null } : (pin ?? keep);
    const t = this.now();
    const changed = this.o.db.$client
      .transaction(() => {
        const m = this.get(conversationId);
        if (!m) throw new MeetingRefusal("not_found", 404);
        if (!MEETING_OPEN.has(m.status) || this.ending(m))
          throw new MeetingRefusal("meeting_not_recording", 409);
        // Only an active (or its owner's off) meeting takes a change (RC1).
        if (halted || m.translationHalted) throw new MeetingRefusal("meeting_translation_unavailable", 409);
        // The same target on the same approval: nothing changes.
        if ((m.targetLang ?? null) === targetLang && !pin) return false;
        // Turned off (RD1): every approval revoked — no line of them goes any more (번역 실패; what was translated
        // stays shown). Turned on again: one new boundary from the next line.
        if (targetLang === null) revokeAll(this.o.db, conversationId, "meeting_translation_off");
        // The next line: after the last segment of the last piece that has any (a flush appends to that piece).
        let from = { seq: 0, index: 0 };
        for (const r of this.pieces(conversationId))
          if (r.segments?.length) from = { seq: r.seq, index: r.segments.length };
        const values = {
          targetLang,
          connectionId: approval.connectionId,
          credentialVersion: approval.credentialVersion,
          revoked: null,
          createdAt: t,
        };
        this.o.db
          .insert(meetingTranslationTargets)
          .values({ meetingId: conversationId, fromSeq: from.seq, fromIndex: from.index, ...values })
          .onConflictDoUpdate({
            target: [
              meetingTranslationTargets.meetingId,
              meetingTranslationTargets.fromSeq,
              meetingTranslationTargets.fromIndex,
            ],
            set: values,
          })
          .run();
        this.o.db
          .update(meetings)
          .set({
            targetLang,
            ...(pin
              ? {
                  translationPinned: true,
                  translationConnectionId: pin.connectionId,
                  translationCredentialVersion: pin.credentialVersion,
                }
              : {}),
            updatedAt: t,
          })
          .where(eq(meetings.conversationId, conversationId))
          .run();
        // The lines' shown state may change with the approval (번역 실패 / 번역 중): the meeting's version raised.
        touchMeeting({ bump: (id) => this.bump(id) }, conversationId);
        return true;
      })
      .immediate();
    if (changed) {
      // #300 (A1): the provisional lines shown now are never sent on this approval — its translation begins after
      // what was heard so far.
      this.liveGuard(() => {
        const tail = this.liveTails.get(conversationId);
        if (tail) this.liveFrom.set(conversationId, { tail, at: tail.heardAt() });
        else this.liveFrom.delete(conversationId);
        this.translator?.liveReset(conversationId);
      });
      if (targetLang !== null) this.translator?.activate(conversationId);
      else this.translator?.drop(conversationId);
      this.changed(conversationId);
      this.wake();
    }
    return this.view(conversationId)!;
  }

  /** #287: waits until no translation batch runs (tests). */
  async translationIdle(): Promise<void> {
    await this.translator?.idle();
  }

  /** #287: what the translation still keeps per meeting (tests). */
  translationTracked() {
    return this.translator?.tracked() ?? { active: 0, gens: 0, jobs: 0, unsaved: 0 };
  }

  /** #287: translation batches running now (tests). */
  translationRunning(): number {
    return this.translator?.running() ?? 0;
  }

  // ---- receiving ----

  private sessionOk(m: MeetingRow, token: string | undefined): boolean {
    if (!token || token.length > 200) return false;
    const a = Buffer.from(sha(token), "hex");
    const b = Buffer.from(m.recorderSession, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * Before a piece's bytes are read: the meeting, the session, the number. A closed recording only takes a piece it
   * already has (the same bytes again — told apart once they are in).
   */
  precheck(conversationId: string, token: string | undefined, seq: number): MeetingRow {
    const m = this.get(conversationId);
    if (!m) throw new MeetingRefusal("not_found", 404);
    if (!this.sessionOk(m, token)) throw new MeetingRefusal("meeting_session_mismatch", 403);
    if (!Number.isInteger(seq) || seq < 1 || seq > MEETING_MAX_PIECES)
      throw new MeetingRefusal("meeting_piece_out_of_range", 400);
    // To be stopped (a failed registration write, review r7): nothing more is taken.
    if (this.ending(m)) throw new MeetingRefusal("meeting_not_recording", 409);
    this.mayRecord(m);
    const had = this.o.db
      .select({ id: meetingPieces.id })
      .from(meetingPieces)
      .where(and(eq(meetingPieces.meetingId, conversationId), eq(meetingPieces.seq, seq)))
      .get();
    // The same piece again is told apart once its bytes are in — while the recording still takes pieces.
    if (had) return m;
    if (m.expectedLastSeq !== null && seq > m.expectedLastSeq)
      throw new MeetingRefusal("meeting_piece_out_of_range", 409);
    if (m.recordedMs > (MEETING_LIMITS.maxSeconds + this.limits.pieceSeconds) * 1000)
      throw new MeetingRefusal("meeting_too_long", 409);
    if ((this.o.freeBytes ?? freeBytes)(this.o.dataDir) < this.limits.uploadFreeBytes)
      throw new MeetingRefusal("meeting_disk_full", 507);
    return m;
  }

  /**
   * The recording still takes pieces (review r1 P1-4, P1-5): the switch on, its owner still allowed to use the local
   * transcription (revoked: the meeting stops), and the recording open. Checked before the bytes are read and again
   * in the transaction that stores them.
   */
  private mayRecord(m: MeetingRow): void {
    if (!this.o.switch.enabled()) throw new MeetingRefusal("meeting_disabled", 403);
    // A closed meeting is refused as it is — its history never changes because of a late piece (review r2).
    if (!MEETING_OPEN.has(m.status)) throw new MeetingRefusal("meeting_not_recording", 409);
    if (!this.o.allowed(m.ownerId)) {
      this.stop(m.conversationId, "meeting_not_allowed");
      throw new MeetingRefusal("meeting_not_allowed", 403);
    }
  }

  /** The meeting's folder (made owner-only), or undefined when it cannot be a plain folder. */
  folder(conversationId: string): string | undefined {
    const p = storagePaths(this.o.dataDir);
    try {
      fs.mkdirSync(p.root, { recursive: true, mode: 0o700 });
      if (!plainFolder(p.meetings)) return undefined;
      const dir = p.meetingDir(conversationId);
      return plainFolder(dir) ? dir : undefined;
    } catch {
      return undefined;
    }
  }

  /** A fresh temporary name in the meeting's folder (same file system as the piece's final name). */
  tempFile(conversationId: string): string | undefined {
    const dir = this.folder(conversationId);
    return dir ? path.join(dir, `.tmp-${crypto.randomUUID()}`) : undefined;
  }

  /**
   * A received piece (`tmp`, capped while it came in): checked to be WebM, then stored under its number — or found to
   * be the one already there. Removes `tmp` in every case.
   */
  accept(input: {
    conversationId: string;
    token: string | undefined;
    seq: number;
    tmp: string;
    bytes: number;
    sha256: string;
    declaredSha?: string | undefined;
  }): { seq: number; sha256: string; duplicate: boolean } {
    const { conversationId, seq, tmp } = input;
    try {
      if (input.bytes === 0) throw new MeetingRefusal("meeting_piece_empty", 400);
      const buf = Buffer.alloc(256);
      let got: number;
      const fd = fs.openSync(tmp, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        got = fs.readSync(fd, buf, 0, buf.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (!isWebm(buf.subarray(0, got))) throw new MeetingRefusal("meeting_piece_type", 415);
      if (input.declaredSha !== undefined && input.declaredSha.toLowerCase() !== input.sha256)
        throw new MeetingRefusal("meeting_piece_hash", 400);
      const t = this.now();
      const out = this.o.db.$client
        .transaction(() => {
          const m = this.get(conversationId);
          if (!m) throw new MeetingRefusal("not_found", 404);
          if (!this.sessionOk(m, input.token)) throw new MeetingRefusal("meeting_session_mismatch", 403);
          if (!this.o.switch.enabled()) {
            // Decided here (review r9, rule F): a recording seen with the switch off — its stop in the ledger now,
            // written once this transaction rolled back.
            if (MEETING_OPEN.has(m.status))
              this.requestEnd(conversationId, { kind: "stop", code: "meeting_switched_off" }, false);
            throw new MeetingRefusal("meeting_disabled", 403);
          }
          if (!MEETING_OPEN.has(m.status) || this.ending(m))
            throw new MeetingRefusal("meeting_not_recording", 409);
          if (!this.o.allowed(m.ownerId)) {
            // Decided here (review r8, rule F): in the ledger now; written once this transaction rolled back.
            this.requestEnd(conversationId, { kind: "stop", code: "meeting_not_allowed" }, false);
            throw new MeetingRefusal("meeting_not_allowed", 403);
          }
          const had = this.o.db
            .select()
            .from(meetingPieces)
            .where(and(eq(meetingPieces.meetingId, conversationId), eq(meetingPieces.seq, seq)))
            .get();
          if (had) {
            if (had.sha256 === input.sha256) return { seq, sha256: input.sha256, duplicate: true };
            if (had.status === "missing") throw new MeetingRefusal("meeting_piece_closed", 409);
            throw new MeetingRefusal("meeting_piece_conflict", 409);
          }
          if (m.expectedLastSeq !== null && seq > m.expectedLastSeq)
            throw new MeetingRefusal("meeting_piece_out_of_range", 409);
          const dir = storagePaths(this.o.dataDir).meetingDir(conversationId);
          // Moved under its number inside this synchronous step: no other request runs between the check above and
          // here, so two pieces never share a name. A file there without a row is a left-over (a crash between the
          // two): it goes first.
          fs.rmSync(pieceFile(dir, seq), { force: true });
          fs.renameSync(tmp, pieceFile(dir, seq));
          this.o.db
            .insert(meetingPieces)
            .values({
              id: crypto.randomUUID(),
              meetingId: conversationId,
              seq,
              status: "received",
              sha256: input.sha256,
              bytes: input.bytes,
              receivedAt: t,
              updatedAt: t,
            })
            .run();
          this.o.db
            .update(meetings)
            .set({ lastPieceAt: t, updatedAt: t })
            .where(eq(meetings.conversationId, conversationId))
            .run();
          return { seq, sha256: input.sha256, duplicate: false };
        })
        .immediate();
      if (!out.duplicate) {
        this.changed(conversationId);
        this.wake();
      }
      return out;
    } catch (e) {
      // The permission taken back or the switch off, seen inside the transaction: its stop written now it rolled
      // back (rule F).
      if (e instanceof MeetingRefusal && (e.code === "meeting_not_allowed" || e.code === "meeting_disabled"))
        this.applyEnd(conversationId);
      throw e;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  /** 회의 종료: the last piece's number. Again with the same number is a success; another one a conflict. */
  finish(conversationId: string, token: string | undefined, lastSeq: number): MeetingView {
    const t = this.now();
    this.o.db.$client
      .transaction(() => {
        const m = this.get(conversationId);
        if (!m) throw new MeetingRefusal("not_found", 404);
        if (!this.sessionOk(m, token)) throw new MeetingRefusal("meeting_session_mismatch", 403);
        // Being ended (RE1): no other transition.
        if (this.ending(m)) throw new MeetingRefusal("meeting_not_recording", 409);
        if (m.expectedLastSeq !== null) {
          if (m.expectedLastSeq !== lastSeq) throw new MeetingRefusal("meeting_finish_conflict", 409);
          return;
        }
        if (m.status !== "recording") throw new MeetingRefusal("meeting_not_recording", 409);
        const top = this.o.db
          .select({ n: sql<number>`max(${meetingPieces.seq})` })
          .from(meetingPieces)
          .where(eq(meetingPieces.meetingId, conversationId))
          .get();
        if ((top?.n ?? 0) > lastSeq) throw new MeetingRefusal("meeting_finish_conflict", 409);
        this.o.db
          .update(meetings)
          .set({ status: "finishing", expectedLastSeq: lastSeq, finishRequestedAt: t, updatedAt: t })
          .where(eq(meetings.conversationId, conversationId))
          .run();
      })
      .immediate();
    // #286 (Q8): the recording is over — its provisional lines and buffer go now.
    this.liveGuard(() => this.liveDiscard(conversationId));
    this.changed(conversationId);
    this.housekeep();
    this.wake();
    return this.view(conversationId)!;
  }

  /** Stops a meeting (확정 사항 4): what was transcribed stays; pieces not transcribed are discarded. */
  stop(conversationId: string, code: MeetingCode): MeetingView | undefined {
    // Only the start's judgement touches a meeting while it is pending (review r5 P1).
    if (this.bootPending()) return this.view(conversationId);
    // In the ledger at once, from what the caller decided — nothing read first (review r7, rule A); its write checks
    // the meeting still records (an ended one keeps its history).
    this.requestEnd(conversationId, { kind: "stop", code });
    return this.view(conversationId);
  }

  /**
   * An end asked for (RE1): in the ledger first — in its phase's slot, unless one is there already (the first intent
   * of a phase wins, review r8 rule E) — the step and the run its phase owns stopped at once, then its end written. A
   * write that fails stays in the ledger for the next tick; nothing else of that phase happens meanwhile.
   */
  private requestEnd(conversationId: string, end: PendingEnd, now = true): void {
    // #286 (Q8): an end intent drops the meeting's provisional lines at once (memory only — never reads, never throws).
    this.liveGuard(() => this.liveDiscard(conversationId));
    const ends = this.pendingEnds.get(conversationId) ?? {};
    if (end.kind === "stop") ends.stop ??= end;
    else ends.finish ??= end;
    this.pendingEnds.set(conversationId, ends);
    this.haltNow(conversationId, end.kind === "stop" ? "stop" : "finish");
    // #287 (P1): a stop (or the switch's end) decided — the translation stops now, before the write (which may fail
    // and be tried again); the ledger keeps it out of every batch's start, send and write meanwhile. A normal end
    // (회의 종료) and failed minutes are not this: the last lines are still translated.
    if (this.translationHalted(conversationId)) this.translator?.drop(conversationId);
    if (now) this.applyEnd(conversationId);
  }

  /**
   * #287 (P1): an end in the ledger that ends this meeting's translation — a recording's stop (any code: the user's,
   * the switch, a permission taken back, a failure, the start's), or a pass's end because the switch went off.
   */
  private translationHalted(conversationId: string): boolean {
    const e = this.pendingEnds.get(conversationId);
    return !!e?.stop || (e?.finish?.kind === "fail" && e.finish.code === "meeting_switched_off");
  }

  /** A pass or minutes of this meeting ended `failed` with this code (RE1). */
  private requestFail(m: MeetingRow, code: MeetingCode, now = true): void {
    this.requestEnd(
      m.conversationId,
      { kind: "fail", code, attempt: m.minutesAttempt, runId: m.minutesRunId },
      now,
    );
  }

  /**
   * The end of a meeting's current phase in the ledger (review r8, rule E): its recording's `stop` while it records,
   * its pass's or minutes' end for this attempt once it is `finalizing` (or `ended`). One of the other phase does not
   * count — it neither blocks nor hides anything.
   */
  private applicableEnd(m: MeetingRow): PendingEnd | undefined {
    const ends = this.pendingEnds.get(m.conversationId);
    if (!ends) return undefined;
    if ((OPEN as readonly string[]).includes(m.status)) return ends.stop;
    if ((m.status === "finalizing" || m.status === "ended") && ends.finish?.attempt === m.minutesAttempt)
      return ends.finish;
    return undefined;
  }

  /** Being ended in its current phase (RE1, rule E): no other transition. */
  private ending(m: MeetingRow): boolean {
    return this.applicableEnd(m) !== undefined;
  }

  /**
   * A meeting being ended: only what the intent's phase owns is stopped (review r8, rule E) — a recording's `stop`
   * stops a recording step; a pass's or minutes' end stops the final pass and the minutes run. Never reads, never
   * throws.
   */
  private haltNow(conversationId: string, phase: "stop" | "finish"): void {
    const c = this.current;
    if (c?.meetingId === conversationId && !c.stop.signal.aborted && c.final === (phase === "finish"))
      c.stop.abort();
    if (phase !== "finish") return;
    // Nothing read (review r7, rule A): the run known with the intent, and the one this process began.
    const end = this.pendingEnds.get(conversationId)?.finish;
    for (const runId of new Set([end?.runId, this.liveMinutes.get(conversationId)]))
      if (runId) void this.o.runs?.interrupt(runId).catch(() => undefined);
  }

  /**
   * The ledger's ends of one meeting written (RE1): its current phase's end applied — the other phase's dropped
   * (a recording's stop once it is over; nothing ends a meeting already ended). True once nothing is left. A write
   * that fails keeps it. Never throws.
   */
  private applyEnd(conversationId: string): boolean {
    const ends = this.pendingEnds.get(conversationId);
    if (!ends) return true;
    const left = () => {
      if (!ends.stop && !ends.finish) this.pendingEnds.delete(conversationId);
      return !ends.stop && !ends.finish;
    };
    try {
      const m = this.get(conversationId);
      if (!m) {
        this.pendingEnds.delete(conversationId);
        return true;
      }
      if ((OPEN as readonly string[]).includes(m.status)) {
        const end = ends.stop;
        if (!end) return left();
        const t = this.now();
        const stopped = this.o.db.$client.transaction(() => {
          const now = this.get(conversationId);
          if (!now || !(OPEN as readonly string[]).includes(now.status)) return false;
          // A piece's failure written with it (its counted length kept) — when the piece is still in the step that
          // failed (a time limit); otherwise nothing is stopped.
          if (end.row) {
            const piece = this.o.db
              .select()
              .from(meetingPieces)
              .where(eq(meetingPieces.id, end.row.id))
              .get();
            if (end.only === "transcribing" && piece?.status !== "transcribing") return false;
            if (end.only === "cut" && (piece === undefined || piece.cutMs === null)) return false;
            const v = this.bump(conversationId);
            if (piece && piece.status === "done")
              this.o.db
                .update(meetingPieces)
                .set({ errorCode: end.code, version: v, updatedAt: t })
                .where(eq(meetingPieces.id, end.row.id))
                .run();
            else if (piece && !TERMINAL.has(piece.status))
              this.o.db
                .update(meetingPieces)
                .set({
                  status: "failed",
                  errorCode: end.code,
                  cutMs: null,
                  version: v,
                  updatedAt: t,
                  ...end.set,
                })
                .where(eq(meetingPieces.id, end.row.id))
                .run();
          }
          this.stopRow(now, end.code);
          return true;
        })();
        delete ends.stop;
        if (stopped) {
          if (end.row)
            logEvent(this.o.log, "warn", "meeting.piece_failed", {
              conversationId,
              meetingSeq: end.row.seq,
              meetingCode: end.code,
            });
          this.afterStop(conversationId, end.code);
        }
        return left();
      }
      // The recording is over: its stop applies no more.
      delete ends.stop;
      if (m.status !== "finalizing" && m.status !== "ended") {
        delete ends.finish;
        return left();
      }
      const end = ends.finish;
      if (!end) return left();
      // The intent is this attempt's (review r7, rule C): another attempt's never touches it.
      if (m.minutesAttempt !== end.attempt) {
        delete ends.finish;
        return left();
      }
      this.haltNow(conversationId, "finish");
      // Complete on its conditional write's success — no read to confirm it.
      const written = end.kind === "judge" ? this.recoverEnd(m) : this.endMinutes(m, "failed", end.code);
      if (!written) return left();
      delete ends.finish;
      this.removeFolder(conversationId);
      return left();
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId, err: e });
      return false;
    }
  }

  /** Every end in the ledger written again (the first pass of every tick). */
  private applyEnds(): void {
    for (const id of [...this.pendingEnds.keys()]) this.applyEnd(id);
  }

  /** After a stop committed: its step stopped, its untranscribed sound gone. */
  private afterStop(conversationId: string, code: MeetingCode): void {
    // Its held words were stored by the stop's own transaction (committed now).
    this.held.delete(conversationId);
    this.replaced.delete(conversationId);
    this.loudRooms.delete(conversationId);
    // #287 (T4): a stopped meeting is translated no further — its batch stopped, its answer never stored.
    this.translator?.drop(conversationId);
    if (
      this.current?.meetingId === conversationId &&
      !this.current.final &&
      !this.current.stop.signal.aborted
    )
      this.current.stop.abort();
    // Stage ④ (L8): a stopped meeting keeps no sound at all — its folder goes now (the sweep tries again).
    this.removeFolder(conversationId);
    this.changed(conversationId);
    logEvent(this.o.log, "info", "meeting.stopped", { conversationId, meetingCode: code });
  }

  /**
   * #297 (PR #346 r5): a piece's segments as they will be stored — every write here (new segments, their words, the
   * speakers, the held words) and the re-mask alike, through the one function the rescrub stores them through too
   * (secrets/serialized.ts `storedSegments`): a segment a value touches keeps its times and speaker, its words the mask
   * alone; not clean even so, the column's approved replacement — no segments (logged with its fixed code). Never
   * refused: a meeting never stops on it.
   */
  private storedSegs(meetingId: string, rowId: string, segs: Segment[]): Segment[] {
    const out = storedSegments(segs, this.o.registry ?? knownSecrets);
    if (segs.length && !out.segments.length)
      logEvent(this.o.log, "warn", "secrets.payload_blocked", { errorCode: SECRET_BLOCKED });
    if (out.replaced.size) {
      const rows = this.replaced.get(meetingId) ?? new Map<string, Set<number>>();
      const marks = rows.get(rowId) ?? new Set<number>();
      for (const k of out.replaced) marks.add(k);
      rows.set(rowId, marks);
      this.replaced.set(meetingId, rows);
    }
    return out.segments;
  }

  /**
   * Masked words added to the segments they belong to (`segs`, copies) — PR #346 r6: the text a segment stores is put
   * together before its replacement is decided (`storedSegs`), and never added to a segment its replacement took whole
   * (its words the mask alone): what the re-mask of the whole text stores too. PR #346 r7: a segment taken whole is one
   * the replacement marked (`marks`) and still the mask alone — a speaker's words that begin with the mask's text get
   * the rest of their words.
   */
  private static addWords(segs: Segment[], ws: readonly Write[], marks?: ReadonlySet<number>): void {
    for (const w of ws) {
      const s = segs[w.index];
      if (s && !(marks?.has(w.index) && s.text === KNOWN_PLACEHOLDER)) s.text += w.text;
    }
  }

  /** What `addWords` holds to for a piece row: the segments a replacement took whole. */
  private marksOf(meetingId: string, rowId: string): ReadonlySet<number> | undefined {
    return this.replaced.get(meetingId)?.get(rowId);
  }

  /**
   * Inside a transaction: masked words appended to the segments they belong to (each row written once, its version
   * the transcript's). Stored words only grow — as every write of them, through `storedSegs` (never refused).
   */
  private appendWords(meetingId: string, writes: readonly Write[], v: number, t: number): void {
    const byRow = new Map<string, Write[]>();
    for (const w of writes) byRow.set(w.rowId, [...(byRow.get(w.rowId) ?? []), w]);
    for (const [rowId, ws] of byRow) {
      const r = this.o.db.select().from(meetingPieces).where(eq(meetingPieces.id, rowId)).get();
      if (!r?.segments) continue;
      const segs = r.segments.map((x) => ({ ...x }));
      MeetingService.addWords(segs, ws, this.marksOf(meetingId, rowId));
      this.o.db
        .update(meetingPieces)
        .set({ segments: this.storedSegs(meetingId, rowId, segs), version: v, updatedAt: t })
        .where(eq(meetingPieces.id, rowId))
        .run();
    }
  }

  /**
   * Inside a transaction: the held characters stored, masked (the meeting ends or stops — 확정 사항 4 keeps them). Never
   * refused (PR #346 r2: the end and the stop must go through): every row as `storedSegs` stores it (PR #346 r5).
   */
  private flushHeld(meetingId: string): void {
    // Memory is left as it is: the caller forgets the held words once this transaction committed (review r5).
    const held = this.held.get(meetingId);
    if (!held?.parts.length) return;
    // The whole meeting judged first (`maskMeeting`): a value registered whose masks could not be written yet is
    // masked on both sides here; then the held words, with every range found, appended.
    const v = this.bump(meetingId);
    const t = this.now();
    const rows = this.pieces(meetingId);
    const texts = rows.flatMap((p) => (p.segments ?? []).map((x) => x.text));
    const whole = maskMeeting(texts, held);
    let k = 0;
    for (const p of rows) {
      const segs = (p.segments ?? []).map((x) => ({ ...x, text: whole.stored[k++]! }));
      if (segs.every((x, i) => x.text === p.segments![i]!.text)) continue;
      // Stored words masked in place: their old bytes may be in the WAL (asked for once this has committed).
      this.markCleanup();
      setImmediate(() => this.o.cleanup?.());
      this.o.db
        .update(meetingPieces)
        .set({ segments: this.storedSegs(meetingId, p.id, segs), version: v, updatedAt: t })
        .where(eq(meetingPieces.id, p.id))
        .run();
    }
    const r = maskStream(whole.held, [], true);
    this.appendWords(meetingId, r.writes, v, t);
  }

  /**
   * The whole meeting masked by reference 2 (`maskMeeting`): every stored segment and the held words judged as one
   * text; the stored rows masked further in one transaction (their and the meeting's versions up), the held words'
   * ranges kept once that committed. `look`: judged only when these values are in it (the rescrub's new ones).
   * `inTx`: called inside the transaction when rows changed. True when rows changed.
   */
  remask(id: string, o: { look?: KnownSecrets; inTx?: () => void } = {}): boolean {
    const held = this.held.get(id);
    let changed = false;
    let removed = false;
    const next = this.o.db.$client
      .transaction(() => {
        const rows = this.pieces(id);
        const texts = rows.flatMap((p) => (p.segments ?? []).map((x) => x.text));
        let hit = true;
        if (o.look) {
          const joined = texts.join("") + (held?.parts.map((p) => p.raw).join("") ?? "");
          // #297: the rows as they are stored too — a value only their JSON text holds.
          hit =
            knownMasks(joined, { tail: true, all: true, registry: o.look }).length > 0 ||
            rows.some((p) => !!p.segments && jsonHolds(JSON.stringify(p.segments), o.look, SEGMENT_NUMBERS));
        }
        const r = hit ? maskMeeting(texts, held) : { stored: texts, held };
        // #297: the final result first — each row's segments with the masked words, as they will be stored — and only
        // from it what changed (the rows, the versions, the clean-up mark, the translations' lines).
        let k = 0;
        const finals = rows.map((p) => {
          if (!p.segments) return p.segments;
          const segs = p.segments.map((x) => ({ ...x, text: r.stored[k++]! }));
          return hit ? this.storedSegs(id, p.id, segs) : segs;
        });
        const differs = rows.map(
          (p, i) => !!p.segments && JSON.stringify(finals[i]) !== JSON.stringify(p.segments),
        );
        if (differs.some(Boolean)) {
          const v = this.bump(id);
          const t = this.now();
          rows.forEach((p, i) => {
            if (!differs[i]) return;
            this.o.db
              .update(meetingPieces)
              .set({ segments: finals[i]!, version: v, updatedAt: t })
              .where(eq(meetingPieces.id, p.id))
              .run();
          });
          changed = true;
          this.markCleanup();
          o.inTx?.();
        }
        const stored = finals.flatMap((segs) => (segs ?? []).map((x) => x.text));
        // #287 (T3, P1, P2): in the same transaction, with the lines as they read after it — the translations whose
        // source reads differently now removed, the rest masked as one text in line order, and every piece whose
        // shown lines changed given the new version.
        const m = this.get(id);
        if (this.translator && m) {
          const seqOf = new Map(rows.map((x) => [x.id, x.seq]));
          const tail = renderHeld(r.held).flatMap((w) =>
            seqOf.has(w.rowId) ? [{ seq: seqOf.get(w.rowId)!, index: w.index, text: w.text }] : [],
          );
          // The rows as they now are (a row emptied by its neutral value has no lines left).
          const now = rows.map((p, i) => ({ ...p, segments: finals[i] ?? p.segments }));
          const tr = this.translator.remaskInTx(id, this.linesOf(m, now, stored, tail), o.look);
          if (tr.changed) {
            changed = true;
            removed = tr.removed;
            o.inTx?.();
          }
        }
        return hit ? r.held : held;
      })
      .immediate();
    if (held && next && this.held.get(id) === held) this.held.set(id, next);
    if (changed) this.o.cleanup?.();
    // #287 (P2): the removed translations' batches made again (a meeting ended normally too — never a stopped one).
    this.translator?.afterRemask(id, removed);
    // The held words' masks may have changed without a row (the live tail): its followers read again.
    this.changed(id);
    return changed;
  }

  /**
   * (a) A value registered, synchronously, before any rescrub or read: every meeting holding words back is masked
   * whole (`remask`). A write that fails leaves the meeting to be stopped right after (확정 사항 4 — its transcript
   * kept); reads mask it meanwhile (c).
   */
  private registered(): void {
    // #287 (T3): a batch under way whose lines read differently now is stopped, its answer dropped.
    let translated: string[] = [];
    try {
      this.translator?.registered();
      translated = this.translator?.translated() ?? [];
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.translation_failed", { err: e });
    }
    // #287 (P2): every meeting with translations masked whole now too — its stale ones removed at once, not only when
    // the background rescrub comes (a translated meeting's read is whole — RE1).
    for (const id of translated) {
      if (this.held.get(id)?.parts.length) continue;
      try {
        this.remask(id);
      } catch (e) {
        logEvent(this.o.log, "warn", "meeting.translation_failed", { conversationId: id, err: e });
      }
    }
    // #286 stage 2 (Q6): a meeting showing provisional lines reads again at once — its held words or not (a value may
    // lie inside or across its lines).
    this.liveGuard(() => {
      for (const [id, tail] of this.liveTails)
        if (tail.lines.length && !this.held.get(id)?.parts.length) this.changed(id);
    });
    for (const [id, held] of [...this.held]) {
      if (!held.parts.length) continue;
      this.changed(id);
      try {
        this.remask(id);
      } catch (e) {
        // Stopped by the next pass (its write just failed): in the ledger now, nothing of it stored meanwhile.
        this.requestEnd(id, { kind: "stop", code: "meeting_storage_failed" }, false);
        logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId: id, err: e });
        setImmediate(() => this.wake());
      }
    }
  }

  /**
   * Inside a transaction that masks stored words in place: the file clean-up marker (`secrets.file_cleanup_pending`,
   * the same contract as every rescrub — ops §30.3), so the WAL frames with the old bytes are checkpointed away.
   */
  private markCleanup(): void {
    setKey(this.o.db.$client, CLEANUP_PENDING_KEY, "1");
  }

  /** Inside a transaction: the meeting `stopped`, its untranscribed pieces `discarded`, its held words stored. */
  private stopRow(m: MeetingRow, code: MeetingCode): void {
    this.flushHeld(m.conversationId);
    const t = this.now();
    this.o.db
      .update(meetings)
      .set({
        status: "stopped",
        errorCode: code,
        endedAt: m.endedAt ?? t,
        // #287 (RA4): a translated meeting's translation halted for good with the stop's own code (one never
        // translated has no translation to halt — r9 P3).
        ...(m.translationPinned
          ? { translationHalted: sql`coalesce(${meetings.translationHalted}, ${code})` }
          : {}),
        updatedAt: t,
      })
      .where(eq(meetings.conversationId, m.conversationId))
      .run();
    // RC1: halted — every approval revoked (번역 실패 for the rest); the meeting's version raised.
    if (m.translationPinned) {
      revokeAll(this.o.db, m.conversationId, code);
      touchMeeting({ bump: (id) => this.bump(id) }, m.conversationId);
    }
    const v = this.bump(m.conversationId);
    this.o.db
      .update(meetingPieces)
      .set({ status: "discarded", version: v, updatedAt: t })
      .where(
        and(
          eq(meetingPieces.meetingId, m.conversationId),
          inArray(meetingPieces.status, ["received", "transcribing"]),
        ),
      )
      .run();
  }

  /** The next transcript version (inside the caller's transaction). */
  private bump(conversationId: string): number {
    const r = this.o.db.$client
      .prepare(
        "UPDATE meetings SET transcript_version = transcript_version + 1 WHERE conversation_id = ? RETURNING transcript_version AS v",
      )
      .get(conversationId) as { v: number } | undefined;
    return r?.v ?? 0;
  }

  // ---- deleting ----

  private deleted(c: ConversationRow): void {
    if (c.kind !== "meeting") return;
    this.closeFollowers(c.id);
    this.held.delete(c.id);
    this.replaced.delete(c.id);
    this.loudRooms.delete(c.id);
    this.keptPending.delete(c.id);
    this.pendingEnds.delete(c.id);
    this.liveMinutes.delete(c.id);
    this.translator?.drop(c.id);
    this.liveGuard(() => this.liveDiscard(c.id));
    if (this.current?.meetingId === c.id) this.current.stop.abort();
    this.removeFolder(c.id);
  }

  /** The meeting's folder gone (true when there is none left). Never throws. */
  removeFolder(conversationId: string): boolean {
    try {
      return removeTree(storagePaths(this.o.dataDir).meetingDir(conversationId));
    } catch {
      return false;
    }
  }

  // ---- stage ④: the end — the final speaker pass, the minutes, the notification ----

  /** Meetings `finalizing`, oldest first. */
  private finalizing(): MeetingRow[] {
    // Not one being ended (RE1): only the ledger ends those.
    return this.o.db
      .select()
      .from(meetings)
      .where(eq(meetings.status, "finalizing"))
      .orderBy(asc(meetings.startedAt))
      .all()
      .filter((m) => !this.ending(m));
  }

  /**
   * The minutes' side of every `finalizing` meeting, on every pass (synchronous, the one path for the first attempt
   * and every 회의록 다시 만들기 — lock L6): the switch off → `failed`; the final pass not written yet → nothing (the
   * worker's step), or its `kept` written again; no run yet → the minutes run begun once no reply runs here; a run →
   * its end judged (L5). One meeting's failure never stops the others.
   */
  private finalizeStep(): void {
    // Only the start's judgement touches a meeting while it is pending (review r5 P1).
    if (this.bootPending()) return;
    let rows: MeetingRow[];
    try {
      rows = this.finalizing();
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.step_failed", { err: e });
      return;
    }
    for (const m of rows) {
      if (this.ending(m)) continue;
      try {
        if (!this.o.switch.enabled()) this.requestFail(m, "meeting_switched_off");
        else if (m.finalPass === null) {
          if (this.keptPending.has(m.conversationId)) this.keepSpeakers(m.conversationId);
        } else if (!this.o.runs) continue;
        else if (m.minutesRunId === null) this.beginMinutes(m);
        else this.judgeMinutes(m);
      } catch (e) {
        logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId: m.conversationId, err: e });
      }
    }
  }

  /**
   * The minutes run (lock L4, L6): a standard run begun the way a scheduled run is — the server's fixed request as the
   * user message, a pending reply, the server-only idempotency key of this attempt (review R1) — and linked to the
   * meeting inside `begin`'s own transaction (review R2: no link, nothing at all). No skill scope (the meeting's tool
   * reads only an unscoped run). A reply running here: tried again on the next pass (`begin` decides — review R13).
   */
  private beginMinutes(m: MeetingRow): void {
    const runs = this.o.runs!;
    const id = m.conversationId;
    if (runs.active(id)) return;
    let r: ReturnType<RunManager["begin"]>;
    let created: string | undefined;
    try {
      created = undefined;
      r = runs.begin({
        conversationId: id,
        userId: m.ownerId,
        idempotencyKey: minutesKey(id, m.minutesAttempt),
        inputText: MEETING_MINUTES_PROMPT,
        prepare: (divider) => {
          divider();
          const user = this.o.conversations.append(id, {
            role: "user",
            parts: [{ type: "text", text: MEETING_MINUTES_PROMPT }],
          });
          const assistant = this.o.conversations.append(id, {
            role: "assistant",
            parts: [],
            status: "pending",
          });
          return { user, assistant };
        },
        onCreated: (run) => {
          this.linkMinutes(m, run);
          // Known as live from its creation (RE2): the switch off stops it before reading anything.
          created = run.id;
          this.liveMinutes.set(m.conversationId, run.id);
        },
      });
    } catch (e) {
      // Rolled back with its transaction: never live.
      if (created && this.liveMinutes.get(m.conversationId) === created)
        this.liveMinutes.delete(m.conversationId);
      // A reply began first, the server is closing, or the meeting changed meanwhile: the next pass looks again.
      if (e instanceof RunBusyError || e instanceof ShuttingDownError || e instanceof MinutesNotLinked)
        return;
      if (
        e instanceof RunAccessDenied ||
        e instanceof NotConversationOwnerError ||
        e instanceof IdempotencyConflictError ||
        // #297 (PR #346 r2): its request refused for good (a known value its parts cannot be rid of) — decided too, never
        // tried again on every pass.
        e instanceof SecretBlocked
      ) {
        // Decided: through the ledger (review r7, rule B) — later ticks only write it again.
        if (e instanceof SecretBlocked)
          logEvent(this.o.log, "warn", "secrets.payload_blocked", {
            conversationId: id,
            errorCode: SECRET_BLOCKED,
          });
        this.requestFail(m, "meeting_minutes_failed");
        return;
      }
      throw e;
    }
    // The key is this attempt's and the link is written with the run: a run found again is linked already — any
    // other (never made by this path) is not this meeting's minutes.
    if (r.reused && this.get(id)?.minutesRunId !== r.run.id) {
      this.requestFail(m, "meeting_minutes_failed");
      return;
    }
    logEvent(this.o.log, "info", "meeting.minutes", {
      conversationId: id,
      runId: r.run.id,
      count: m.minutesAttempt,
    });
    this.changed(id);
  }

  /** Inside `begin`'s transaction: the run linked to this attempt of a meeting still waiting for it — or all undone. */
  private linkMinutes(m: MeetingRow, run: RunRow): void {
    // Being ended (RE1): no minutes begin.
    if (this.ending(m)) throw new MinutesNotLinked();
    const linked = this.o.db
      .update(meetings)
      .set({ minutesRunId: run.id, updatedAt: this.now() })
      .where(
        and(
          eq(meetings.conversationId, m.conversationId),
          eq(meetings.status, "finalizing"),
          eq(meetings.minutesAttempt, m.minutesAttempt),
          isNull(meetings.minutesRunId),
          sql`${meetings.finalPass} IS NOT NULL`,
        ),
      )
      .run();
    if (linked.changes !== 1) throw new MinutesNotLinked();
  }

  /**
   * The minutes run's end as judged (lock L5, review R9): still running — undefined; `done` — the artifacts this run made in this
   * conversation (every kind, by their own row's run) must be exactly one, a markdown one: `done` with it, else
   * `failed` (`meeting_minutes_missing` — none picked by the server); failed, stopped or gone — `failed`
   * (`meeting_interrupted` when a restart ended it).
   */
  private decideMinutes(
    m: MeetingRow,
  ): { status: "done"; artifactId: string } | { status: "failed"; code: MeetingCode } | undefined {
    const run = this.o.runs?.get(m.minutesRunId!);
    if (run && (run.status === "queued" || run.status === "running")) return undefined;
    if (run?.status === "done") {
      const made = this.o.db
        .select({ id: artifacts.id, kind: artifacts.kind })
        .from(artifacts)
        .where(and(eq(artifacts.conversationId, m.conversationId), eq(artifacts.runId, run.id)))
        .all();
      return made.length === 1 && made[0]!.kind === "markdown"
        ? { status: "done", artifactId: made[0]!.id }
        : { status: "failed", code: "meeting_minutes_missing" };
    }
    return {
      status: "failed",
      code: run?.errorCode === "server_restart" ? "meeting_interrupted" : "meeting_minutes_failed",
    };
  }

  /** On a pass: `done` written as decided; a failure through the ledger (review r7, rule B). */
  private judgeMinutes(m: MeetingRow): void {
    const d = this.decideMinutes(m);
    if (!d) return;
    if (d.status === "done") this.endMinutes(m, "done", null, d.artifactId);
    else this.requestFail(m, d.code);
  }

  /**
   * A meeting's end (review R5): written only when it is still in the state, attempt and run this was decided on —
   * then its followers told, the end logged and notified once. False when something else came first.
   */
  private endMinutes(
    m: MeetingRow,
    status: "done" | "failed",
    code: MeetingCode | null,
    artifactId: string | null = null,
  ): boolean {
    const id = m.conversationId;
    const t = this.now();
    // #287 (r9 P2-3): the minutes' or the pass's end never writes the translation's halt — the switch halts every
    // translation itself (`haltAll`), a restart's cut is the start's own judgment (`bootJudge`, its lines still to send).
    const done = this.o.db.$client.transaction(() => {
      const r = this.o.db
        .update(meetings)
        .set({
          status,
          errorCode: code,
          minutesArtifactId: status === "done" ? artifactId : null,
          // A pass that never ran is never run any more: the speakers stay provisional.
          finalPass: sql`coalesce(${meetings.finalPass}, 'kept')`,
          updatedAt: t,
        })
        .where(
          and(
            eq(meetings.conversationId, id),
            eq(meetings.status, m.status),
            eq(meetings.minutesAttempt, m.minutesAttempt),
            m.minutesRunId === null
              ? isNull(meetings.minutesRunId)
              : eq(meetings.minutesRunId, m.minutesRunId),
          ),
        )
        .run();
      return r;
    })();
    if (done.changes !== 1) return false;
    this.liveMinutes.delete(id);
    this.keptPending.delete(id);
    this.changed(id);
    logEvent(this.o.log, status === "done" ? "info" : "warn", "meeting.minutes", {
      conversationId: id,
      ...(m.minutesRunId ? { runId: m.minutesRunId } : {}),
      count: m.minutesAttempt,
      ...(code ? { meetingCode: code } : {}),
    });
    this.notifyEnd(m, status, code);
    return true;
  }

  /**
   * The owner told once per attempt (review R11): the switch they set (`wants`), fixed words only, the link of the
   * minutes' reply (#724 C14) — the conversation's when that is not in its history any more, or none were made. A
   * publish that fails is logged, never tried again.
   */
  private notifyEnd(m: MeetingRow, status: "done" | "failed", code: MeetingCode | null): void {
    try {
      const n = this.o.notifications?.();
      if (!n) return;
      const kind = status === "done" ? "meeting_done" : "meeting_failed";
      if (!(n.wants?.(m.ownerId, kind) ?? true)) return;
      const run = status === "done" && m.minutesRunId ? this.o.runs?.get(m.minutesRunId) : undefined;
      const reply = run && this.o.conversations.message(m.conversationId, run.assistantMessageId);
      const url = `/c/${m.conversationId}${reply?.active ? `#m-${reply.id}` : ""}`;
      const ref = { kind: "conversation", id: m.conversationId };
      n.publish(
        m.ownerId,
        kind === "meeting_done"
          ? { kind, url, ref }
          : { kind, reason: MEETING_FAILED_SHORT[code ?? ""] ?? "작성 실패", url, ref },
        { dedupeKey: `meeting:${m.conversationId}:${m.minutesAttempt}:end` },
      );
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId: m.conversationId, err: e });
    }
  }

  /**
   * A pass or minutes cut short (the switch off — L3): its step stopped, its minutes run stopped (only that run — a
   * question's reply goes on), `failed` with the code, its sound gone.
   */
  /**
   * 회의록 다시 만들기 (review R10): only the failed attempt the page saw starts another — `finalizing` again, no run,
   * the attempt +1 (its own key); the next pass begins it. An earlier attempt than the current one, or one under way
   * (another tab, a resend): the meeting as it is. The current attempt done, a stopped or recording meeting: refused.
   */
  retryMinutes(conversationId: string, attempt: number): MeetingView {
    const t = this.now();
    const again = this.o.db.$client
      .transaction(() => {
        const m = this.get(conversationId);
        if (!m) throw new MeetingRefusal("not_found", 404);
        // An attempt before the current one (another tab, a resend that came late): the meeting as it is now —
        // whatever became of the next attempt, done too (PR #278 review r1 P2).
        if (attempt < m.minutesAttempt || m.status === "finalizing") return false;
        if (m.status !== "failed") throw new MeetingRefusal("meeting_minutes_conflict", 409);
        if (m.minutesAttempt !== attempt) return false;
        const r = this.o.db
          .update(meetings)
          .set({
            status: "finalizing",
            finalPass: sql`coalesce(${meetings.finalPass}, 'kept')`,
            minutesRunId: null,
            minutesArtifactId: null,
            errorCode: null,
            minutesAttempt: m.minutesAttempt + 1,
            updatedAt: t,
          })
          .where(
            and(
              eq(meetings.conversationId, conversationId),
              eq(meetings.status, "failed"),
              eq(meetings.minutesAttempt, attempt),
            ),
          )
          .run();
        // #660: the next attempt finds the names anew, never reading this one's.
        if (r.changes === 1) this.forgetFound(conversationId);
        return r.changes === 1;
      })
      .immediate();
    if (again) {
      this.changed(conversationId);
      this.wake();
    }
    return this.view(conversationId)!;
  }

  /**
   * At start (review R5, lock L11): a meeting this process did not finish — `finalizing`, or `ended` by an earlier
   * build. Its minutes run already over (a restart after it ended): judged as on any pass. Otherwise `failed`
   * (`meeting_interrupted`), its speakers `kept` when the pass never ran.
   */
  private recoverEnd(m: MeetingRow): boolean {
    const run = m.minutesRunId ? this.o.runs?.get(m.minutesRunId) : undefined;
    const d =
      run && (run.status === "done" || run.status === "failed" || run.status === "interrupted")
        ? this.decideMinutes(m)
        : ({ status: "failed", code: "meeting_interrupted" } as const);
    if (!d) return false;
    return d.status === "done"
      ? this.endMinutes(m, "done", null, d.artifactId)
      : this.endMinutes(m, "failed", d.code);
  }

  /** The final pass could not run or failed: the speakers stay provisional (`kept`) — written again until it is. */
  private keepSpeakers(conversationId: string): void {
    // Being ended (RE1): its end writes the pass (`kept`) itself.
    if (this.pendingEnds.get(conversationId)?.finish) {
      this.keptPending.delete(conversationId);
      return;
    }
    let kept: boolean;
    try {
      kept =
        this.o.db
          .update(meetings)
          .set({ finalPass: "kept", updatedAt: this.now() })
          .where(
            and(
              eq(meetings.conversationId, conversationId),
              eq(meetings.status, "finalizing"),
              isNull(meetings.finalPass),
            ),
          )
          .run().changes === 1;
    } catch (e) {
      this.keptPending.add(conversationId);
      logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId, err: e });
      return;
    }
    this.keptPending.delete(conversationId);
    if (kept) this.afterFinal(conversationId, "kept");
  }

  /** After the pass was written: followers told, the sound gone (L8), logged. */
  private afterFinal(conversationId: string, pass: "final" | "kept"): void {
    this.changed(conversationId);
    this.removeFolder(conversationId);
    logEvent(this.o.log, pass === "final" ? "info" : "warn", "meeting.finalized", {
      conversationId,
      ...(pass === "kept" ? { meetingCode: "meeting_final_failed" as const } : {}),
    });
    this.wake();
  }

  /**
   * The final speaker pass (lock L1): the whole recording's PCM on the meeting's timeline into one WAV, Nemotron once,
   * every stored segment labelled by `labelSpeakers` — the words never touched. A step that hangs ends at
   * `stepTimeoutMs`; stopped by the switch, the deletion or the server closing, nothing is written here (their own
   * paths end the meeting).
   */
  private async runFinal(job: FinalJob): Promise<void> {
    const id = job.meeting.conversationId;
    const stop = new AbortController();
    this.current = { meetingId: id, stop, final: true };
    const started = this.now();
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      stop.abort();
    }, this.limits.stepTimeoutMs);
    let outcome: "final" | "kept" | "gone";
    try {
      outcome = await this.finalPass(job.meeting, stop.signal);
    } catch (e) {
      outcome = "kept";
      logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId: id, err: e });
    } finally {
      clearTimeout(deadline);
      if (this.workdirNow) removeTree(this.workdirNow);
      this.workdirNow = undefined;
      if (this.current?.stop === stop) this.current = undefined;
    }
    if (outcome === "kept" && stop.signal.aborted && !timedOut) outcome = "gone";
    if (outcome === "kept") this.keepSpeakers(id);
    logEvent(this.o.log, "info", "meeting.step", { conversationId: id, durationMs: this.now() - started });
  }

  /** The final pass's work: `final` once stored, `kept` when it could not be done, `gone` when it is not ours to end. */
  private async finalPass(meeting: MeetingRow, signal: AbortSignal): Promise<"final" | "kept" | "gone"> {
    const id = meeting.conversationId;
    if (!this.o.switch.enabled()) return "gone";
    const ready = this.o.state();
    // Its preconditions (L3): the audio set here, the owner still allowed — else no Nemotron, `kept`.
    if (ready.state !== "available" || !this.o.allowed(meeting.ownerId)) return "kept";
    const dir = storagePaths(this.o.dataDir).meetingDir(id);
    const rows = this.placed(this.pieces(id));
    // Every transcribed piece's PCM looked at (no links) — one file open at a time (PR #278 review r2 P2: a 2-hour
    // meeting has 240) — and its real size checked against its counted length, both ways, before a byte is read:
    // missing or damaged — `kept` (review r1 P2). Its identity is kept to check it is the same file when it is read.
    const files = new Map<number, PcmFile>();
    for (const r of rows) {
      if (r.status !== "done" || r.durationMs === null) continue;
      const f = probePcm(pcmFile(dir, r.seq));
      if (!f || !pcmFits(f.size, r.durationMs)) return "kept";
      files.set(r.seq, f);
    }
    const layout = finalLayout(
      rows,
      this.limits.pieceSeconds * 1000,
      new Map([...files].map(([seq, f]) => [seq, f.size])),
    );
    // Nothing transcribed: nothing to label (Nemotron is not run on silence).
    if (!layout.parts.length) return "kept";
    // Room for the WAV (its real end) and the reserve, read now (unknown: `kept`).
    const free = this.freeNow();
    if (free === undefined || free < layout.total + 44 + this.limits.uploadFreeBytes) return "kept";
    const workdir = this.workdir();
    this.workdirNow = workdir;
    const wav = path.join(workFolders(workdir).out, "full.wav");
    if (!this.writeFullWav(wav, files, layout, signal)) return "kept";
    // The WAV stays in the step's folder until the step ends: a removal refused never costs the result (the sweep
    // takes it — review r1 P2).
    const d = await untilStopped(
      this.o.runner.diarize(
        { env: ready.env, workdir, wav, language: "ko", threshold: AUDIO_LIMITS.threshold.default },
        signal,
      ),
      signal,
    );
    if (signal.aborted) return "kept";
    if (!this.o.switch.enabled()) return "gone";
    if (!d.ok || !this.o.allowed(meeting.ownerId)) return "kept";
    // (seq, index) → speaker, from the stored segments as they are now (only blank texts matter here: they get none).
    const keys: string[] = [];
    const stt: { start: number; end: number; text: string }[] = [];
    for (const r of this.pieces(id)) {
      if (r.status !== "done") continue;
      for (const [index, x] of (r.segments ?? []).entries()) {
        keys.push(`${r.seq}.${index}`);
        stt.push({ start: x.start / 1000, end: x.end / 1000, text: x.text });
      }
    }
    const { labels } = labelSpeakers(stt, d.turns);
    const speakerOf = new Map(keys.map((k, i) => [k, labels[i] ?? null]));
    return this.storeFinal(id, speakerOf) ? "final" : "gone";
  }

  /** Free space of the data volume now, or undefined when it cannot be read. */
  private freeNow(): number | undefined {
    if (this.o.freeBytes) return this.o.freeBytes(this.o.dataDir);
    try {
      const st = fs.statfsSync(this.o.dataDir);
      return st.bavail * st.bsize;
    } catch {
      return undefined;
    }
  }

  /**
   * The whole meeting's WAV (review R6, R7): the header, then every placed piece's PCM once at its place — an overlap
   * cut from the front of the later piece, a gap zeros (one reused block) — written in blocks, never whole in memory.
   * False when a piece's PCM is missing, damaged or short, or the disk refused (the partial file goes with the step's
   * folder).
   */
  private writeFullWav(
    wav: string,
    files: ReadonlyMap<number, PcmFile>,
    layout: { parts: FinalPart[]; total: number },
    signal: AbortSignal,
  ): boolean {
    let fd: number;
    try {
      fd = fs.openSync(
        wav,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
        0o600,
      );
    } catch {
      return false;
    }
    const zeros = Buffer.alloc(Math.min(WAV_BLOCK, Math.max(2, layout.total)));
    const block = Buffer.alloc(WAV_BLOCK);
    const put = (b: Buffer) => {
      for (let at = 0; at < b.length;) at += fs.writeSync(fd, b, at, Math.min(WAV_BLOCK, b.length - at));
    };
    const silence = (n: number) => {
      for (let left = n; left > 0; left -= zeros.length) put(zeros.subarray(0, Math.min(zeros.length, left)));
    };
    try {
      put(wavHeader(layout.total));
      let cursor = 0;
      for (const part of layout.parts) {
        if (signal.aborted) return false;
        const f = files.get(part.seq);
        if (!f) return false;
        // Opened again (no links) only while it is copied: still the very file looked at, of the same size.
        let pcm: number;
        try {
          pcm = fs.openSync(f.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
        } catch {
          return false;
        }
        try {
          const st = fs.fstatSync(pcm);
          if (!st.isFile() || st.dev !== f.dev || st.ino !== f.ino || st.size !== f.size) return false;
          if (part.start > cursor) {
            silence(part.start - cursor);
            cursor = part.start;
          }
          // Its bytes from where the cursor is (an overlap cut from its front), in blocks, to its real end.
          for (let at = cursor - part.start; at < part.bytes;) {
            const n = fs.readSync(pcm, block, 0, Math.min(block.length, part.bytes - at), at);
            // The file changed under the step (shorter than it was): a damaged recording.
            if (n <= 0) return false;
            put(block.subarray(0, n));
            at += n;
            cursor += n;
          }
        } finally {
          fs.closeSync(pcm);
        }
      }
      silence(layout.total - cursor);
      return true;
    } catch {
      return false;
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * The final speakers stored (review R4): in one transaction, while the meeting is still `finalizing` without a pass,
   * each done piece's segments read again as they are now and only `speaker` set — words masked meanwhile stay as
   * they are — the meeting's version raised once (even when no speaker changed) and written to every changed piece;
   * `final_pass = 'final'`. False when the meeting was no
   * longer waiting for it. A write that fails throws (the caller keeps the provisional speakers).
   */
  private storeFinal(conversationId: string, speakerOf: ReadonlyMap<string, number | null>): boolean {
    const t = this.now();
    const ok = this.o.db.$client
      .transaction(() => {
        const m = this.get(conversationId);
        if (!m || m.status !== "finalizing" || m.finalPass !== null) return false;
        // Being ended (RE1): the pass is not committed.
        if (this.ending(m)) return false;
        // One new version for the final commit (the view says the pass is in), written to the changed pieces only.
        const v = this.bump(conversationId);
        for (const r of this.pieces(conversationId)) {
          if (r.status !== "done" || !r.segments?.length) continue;
          let changed = false;
          const segs = r.segments.map((x, index) => {
            const sp = speakerOf.get(`${r.seq}.${index}`) ?? null;
            if (sp === x.speaker) return x;
            changed = true;
            return { ...x, speaker: sp };
          });
          if (!changed) continue;
          this.o.db
            .update(meetingPieces)
            .set({ segments: this.storedSegs(conversationId, r.id, segs), version: v, updatedAt: t })
            .where(eq(meetingPieces.id, r.id))
            .run();
        }
        this.o.db
          .update(meetings)
          .set({ finalPass: "final", updatedAt: t })
          .where(eq(meetings.conversationId, conversationId))
          .run();
        return true;
      })
      .immediate();
    if (ok) this.afterFinal(conversationId, "final");
    return ok;
  }

  // ---- the engine ----

  /** The lock-holding server: other processes' recordings stopped, left-over folders removed, then the loop. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.recover();
    // RC3: a translation the restart cut (lines still to translate) is halted `meeting_interrupted`.
    try {
      this.translator?.bootHalt();
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.translation_failed", { err: e });
    }
    this.timer = setInterval(() => void this.tick(), this.limits.tickMs);
    this.timer.unref();
    this.liveTimer = setInterval(() => this.liveTick(), this.limits.liveTickMs);
    this.liveTimer.unref();
    this.wake();
  }

  /** No new work; the step under way is stopped. Recordings stay as they are (the next start stops them). */
  async close(): Promise<void> {
    this.closed = true;
    this.closeFollowers();
    this.offRegistered();
    clearInterval(this.timer);
    clearInterval(this.liveTimer);
    let live: Promise<void> = Promise.resolve();
    this.liveGuard(() => {
      this.liveDiscardAll();
      live = this.liveStopWorker();
    });
    this.current?.stop.abort();
    await Promise.all([this.slot, this.translator?.close(), live]);
  }

  /** Waits for the worker to have nothing left to do right now (tests): passes, then every step they start. */
  async idle(): Promise<void> {
    for (;;) {
      this.wake();
      const step = this.slot;
      if (!step) return;
      await step;
    }
  }

  /** At start: the start's judgement (`settleBoot`, tried again on every pass until it is done), then the clean-up. */
  private recover(): void {
    this.settleBoot();
    // #286 (PR #293 replan 2, RT6): an earlier server's live folders go with the sweep (its worker ends by itself).
    this.sweep();
  }

  /** The meetings the last process left (read for the start's judgement): recording or finishing, and ending. */
  private bootRows(): { open: MeetingRow[]; ends: MeetingRow[] } {
    return {
      open: this.o.db
        .select()
        .from(meetings)
        .where(inArray(meetings.status, [...OPEN]))
        .orderBy(asc(meetings.startedAt))
        .all()
        .filter((m) => m.boot !== this.boot),
      ends: this.o.db
        .select()
        .from(meetings)
        .where(inArray(meetings.status, ["finalizing", "ended"]))
        .orderBy(asc(meetings.startedAt))
        .all(),
    };
  }

  /**
   * The start's judgement (PR #278 review r1, r2 P1): once the meetings the last process left are read, each gets its
   * end on its own — a recording `stopped` (one that cannot be written stays in the ledger, `pendingEnds`,
   * before anything of it runs), a pass or minutes the last process did not finish (and an `ended` row of an earlier
   * build, L11) judged by `recoverEnd`; one whose end cannot be written stays the start's (in the ledger): no pass and no
   * minutes ever begin for it, its end is written again on the next passes. A reading that fails settles nothing: the
   * normal work stays paused and the reading is tried again on the next pass.
   */
  private settleBoot(): void {
    if (this.bootSettled) return;
    let rows: { open: MeetingRow[]; ends: MeetingRow[] };
    try {
      rows = this.bootRows();
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.sweep_failed", { err: e });
      return;
    }
    // Every one of them is the start's, in the ledger (RE1) until its end is written: no other path touches it
    // meanwhile, and the routes stay closed.
    for (const m of rows.open)
      this.requestEnd(m.conversationId, { kind: "stop", code: "meeting_interrupted", boot: true }, false);
    for (const m of rows.ends)
      this.requestEnd(
        m.conversationId,
        { kind: "judge", attempt: m.minutesAttempt, runId: m.minutesRunId, boot: true },
        false,
      );
    this.bootSettled = true;
    const count = rows.open.length + rows.ends.length;
    this.applyEnds();
    if (count) logEvent(this.o.log, "info", "meeting.recovered", { count });
  }

  /**
   * The one clean-up of meeting sound (#273 stage ④, lock L8, review R3) — at start and on every pass, whatever the
   * switch: a meeting's folder stays only while it is recording or finishing, or `finalizing` before its final pass
   * (`final_pass` null); every other folder (a closed meeting, a meeting gone) is removed, and every step folder but the
   * one of the step under way. A removal the file system refuses is simply tried again on the next pass: a meeting's
   * sound counts as deleted only once its folder is not there. Only plain folders inside DATA_DIR are walked (the same
   * checks as an upload's — review r1 P2-5).
   */
  private sweep(): void {
    const p = storagePaths(this.o.dataDir);
    let ok = true;
    let rootReal = p.root;
    try {
      rootReal = fs.realpathSync.native(p.root);
    } catch {
      return; // no data folder yet: nothing to walk
    }
    const walkable = (dir: string) => {
      const st = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!st) return false;
      if (st.isSymbolicLink() || !st.isDirectory() || !isInside(fs.realpathSync.native(dir), rootReal)) {
        ok = false;
        return false;
      }
      return true;
    };
    try {
      if (walkable(p.meetingScratch))
        for (const n of fs.readdirSync(p.meetingScratch)) {
          const dir = path.join(p.meetingScratch, n);
          if (this.workdirNow && path.basename(this.workdirNow) === n) continue;
          // #286 (Q5): the resident worker's generation folder, while it runs and until its exit was seen.
          if (this.liveDir && path.basename(this.liveDir) === n) continue;
          if (!removeTree(dir)) ok = false;
        }
      if (walkable(p.meetings))
        for (const n of fs.readdirSync(p.meetings)) {
          const m = /^[A-Za-z0-9_-]{1,128}$/.test(n) ? this.get(n) : undefined;
          if (m && this.needsSound(m)) continue;
          if (!removeTree(path.join(p.meetings, n))) ok = false;
        }
    } catch {
      ok = false;
    }
    if (!ok) {
      // Said once until a sweep succeeds again (it runs every second).
      if (!this.sweepFailed) logEvent(this.o.log, "warn", "meeting.sweep_failed");
      this.sweepFailed = true;
    } else this.sweepFailed = false;
  }

  /** The only states whose sound is kept (L8): recording, finishing, or finalizing before the final pass. */
  private needsSound(m: MeetingRow): boolean {
    // Removed only for an end that applies to the row as read (rule E): a stop left from the recording never removes
    // the sound a pending final pass needs.
    if (this.ending(m)) return false;
    return (
      (OPEN as readonly string[]).includes(m.status) || (m.status === "finalizing" && m.finalPass === null)
    );
  }

  /**
   * Runs the passes now — the start's judgement until it is done, housekeeping, the minutes, the clean-up: synchronous,
   * on every tick, never waiting for the audio slot — then starts the next step if the slot is free.
   */
  wake(): void {
    if (!this.started || this.closed) return;
    this.passes();
    this.pump();
  }

  /** A tick: steps that changed nothing may be picked again; the passes now; the step under way. */
  tick(): Promise<void> {
    this.stale.clear();
    this.wake();
    return this.slot ?? Promise.resolve();
  }

  private passes(): void {
    if (this.inPasses) return;
    this.inPasses = true;
    try {
      const each = (pass: () => void) => {
        try {
          pass();
        } catch (e) {
          logEvent(this.o.log, "warn", "meeting.step_failed", { err: e });
        }
      };
      // The start's judgement first; while it is pending it alone touches the meetings (review r5 P1) — the others
      // check the same verdict themselves, whoever calls them.
      each(() => this.settleBoot());
      // The ledger's ends first (RE1), then everything else.
      if (this.bootSettled) each(() => this.applyEnds());
      each(() => this.housekeep());
      each(() => this.finalizeStep());
      // #287: the translation's own jobs (never the audio slot; nothing waits for them).
      each(() => this.translator?.step());
      // The clean-up whatever else: a meeting's sound never waits for another's step (PR #278 review r2 P2).
      each(() => this.sweep());
    } finally {
      this.inPasses = false;
    }
  }

  /** The audio slot: the next step on the whole server, when none runs (and the start's judgement is done). */
  private pump(): void {
    // #286 (Q2): a provisional step holding the slot gives way as soon as confirmed work is there.
    if (this.slot) return this.liveGuard(() => this.liveYield());
    if (this.closed || this.bootPending()) return;
    let job: Job | FinalJob | undefined;
    try {
      job = this.nextJob();
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.step_failed", { err: e });
      return;
    }
    if (!job) return;
    // #286 (Q2): the time from confirmed work's arrival to its start, when a provisional step was in its way.
    // Taken out first; measured and logged only inside the guard (PR #293 r6: a log that fails never keeps the
    // confirmed step from starting).
    const yieldAt = this.liveYieldAt;
    this.liveYieldAt = undefined;
    if (yieldAt !== undefined)
      this.liveGuard(() =>
        logEvent(this.o.log, "info", "meeting.live_yield", { durationMs: this.now() - yieldAt }),
      );
    const which = jobKey(job);
    let done!: () => void;
    // Taken before the step starts: whatever it wakes on its way never starts a second one.
    this.slot = new Promise<void>((r) => (done = r));
    void (async () => {
      try {
        await this.runJob(job);
      } catch (e) {
        logEvent(this.o.log, "warn", "meeting.step_failed", { err: e });
      } finally {
        this.slot = undefined;
        try {
          if (this.started && !this.closed) {
            // Next again (it changed nothing): left to the next tick, whatever wakes the worker meanwhile.
            try {
              const again = this.nextJob();
              if (again && jobKey(again) === which) this.stale.add(which);
            } catch {
              this.stale.add(which);
            }
            this.passes();
            this.pump();
          }
        } finally {
          done();
        }
      }
    })();
  }

  /**
   * Meetings with work left, oldest first (review r2 ROOT B): every piece of work a meeting still has is in its own
   * state — it stays `recording` or `finishing` until its last piece, tail and speakers are stored, and is `ended`
   * only when nothing remains. So the switch, a permission taken back and a restart all find the work the same way.
   */
  private working(): MeetingRow[] {
    // A meeting the start still owns (its end not written yet) is no one else's to touch — review r4 P1.
    return this.o.db
      .select()
      .from(meetings)
      .where(inArray(meetings.status, [...OPEN]))
      .orderBy(asc(meetings.startedAt))
      .all()
      .filter((m) => !this.ending(m));
  }

  /**
   * What a meeting has left, read from its rows — the one place this is decided (review r3): `next`, the next step in
   * order (none while a hole waits); `steps`, the steps left to run (words, speakers, tails); `waiting`, the pieces
   * still to arrive (holes, and after 회의 종료 the ones up to the last). A done piece's speakers are left while the
   * speaker state has not been tried up to its end; its tail while it was cut and no piece after it will take the
   * tail (the next is missing, or it is the last one). Nothing left: `steps` and `waiting` 0 and no `next`.
   */
  private remaining(
    m: MeetingRow,
    pieces: readonly Placed[],
  ): { next: Job | undefined; steps: number; waiting: number } {
    const tried = Math.max(m.liveSpeakers?.until ?? 0, m.liveSpeakers?.tried ?? 0);
    let next: Job | undefined;
    let blocked = false;
    let steps = 0;
    let waiting = 0;
    let prev: Placed | undefined;
    let expect = 1;
    const take = (j: Job) => {
      if (!next && !blocked) next = j;
    };
    for (const [i, r] of pieces.entries()) {
      // A hole: its pieces are awaited; nothing after it runs before (it is recorded missing or arrives).
      if (r.seq !== expect) {
        waiting += r.seq - expect;
        blocked = true;
      }
      expect = r.seq + 1;
      if (r.status === "received" || r.status === "transcribing") {
        steps++;
        take({ kind: "piece", meeting: m, row: r, prev });
      } else if (r.status === "done") {
        if (r.durationMs !== null && r.at + r.durationMs > tried) {
          steps++;
          take({ kind: "speakers", meeting: m, row: r });
        }
        const after = pieces[i + 1];
        const lost = after ? after.seq === r.seq + 1 && after.status === "missing" : false;
        const last = !after && m.status === "finishing" && m.expectedLastSeq === r.seq;
        if (r.cutMs !== null && (lost || last)) {
          steps++;
          take({ kind: "flush", meeting: m, row: r });
        }
      }
      prev = r;
    }
    if (m.status === "finishing" && m.expectedLastSeq !== null)
      waiting += Math.max(0, m.expectedLastSeq - (expect - 1));
    return { next, steps, waiting };
  }

  /** Recordings that went quiet, 회의 종료 that waited long enough, holes that will not fill, the switch turned off. */
  private housekeep(): void {
    // Only the start's judgement touches a meeting while it is pending (review r5 P1).
    if (this.bootPending()) return;
    const t = this.now();
    const rows = this.working();
    for (const m of rows) {
      // The switch off or the owner no longer allowed: nothing more is taken or transcribed (review r1 P1-4, P1-5).
      if (!this.o.switch.enabled()) {
        this.stop(m.conversationId, "meeting_switched_off");
        continue;
      }
      if (!this.o.allowed(m.ownerId)) {
        this.stop(m.conversationId, "meeting_not_allowed");
        continue;
      }
      if (m.status === "recording" && t - m.lastPieceAt > this.limits.idleMs) {
        this.stop(m.conversationId, "meeting_idle");
        continue;
      }
      const pieces = this.pieces(m.conversationId);
      const have = new Set(pieces.map((p) => p.seq));
      const top = Math.max(0, ...pieces.map((p) => p.seq));
      const missing: number[] = [];
      if (m.status === "finishing" && m.expectedLastSeq !== null) {
        const absent = [];
        for (let s = 1; s <= m.expectedLastSeq; s++) if (!have.has(s)) absent.push(s);
        if (absent.length && t - (m.finishRequestedAt ?? t) <= this.limits.finishWaitMs) continue;
        missing.push(...absent);
      } else {
        // A hole below a piece that came long ago will not fill any more: timed from the first piece after it
        // that arrived (the earliest evidence of the hole — review r1 P2-1).
        for (let s = 1; s < top; s++) {
          if (have.has(s)) continue;
          const first = Math.min(
            ...pieces.filter((p) => p.seq > s && p.receivedAt !== null).map((p) => p.receivedAt!),
          );
          if (Number.isFinite(first) && t - first > this.limits.gapWaitMs) missing.push(s);
        }
      }
      let ended = false;
      this.o.db.$client
        .transaction(() => {
          const now = this.get(m.conversationId);
          if (!now || !(OPEN as readonly string[]).includes(now.status)) return;
          // Being ended (RE1): no other transition.
          if (this.ending(now)) return;
          if (missing.length) {
            const v = this.bump(m.conversationId);
            for (const s of missing)
              this.o.db
                .insert(meetingPieces)
                .values({
                  id: crypto.randomUUID(),
                  meetingId: m.conversationId,
                  seq: s,
                  status: "missing",
                  errorCode: "meeting_piece_missing",
                  version: v,
                  updatedAt: t,
                })
                .onConflictDoNothing()
                .run();
          }
          // Done recording only once nothing at all remains (every piece, tail and speaker step stored): `finalizing`
          // (stage ④) — the final speaker pass, then the minutes.
          const left = this.remaining(now, this.placed(this.pieces(now.conversationId)));
          if (now.status === "finishing" && !left.next && left.steps === 0 && left.waiting === 0) {
            // The held words go in with the meeting's end.
            this.flushHeld(now.conversationId);
            this.o.db
              .update(meetings)
              // `ended_at`: when its last step was done (the recording's own end is `finish_requested_at`).
              .set({ status: "finalizing", finalPass: null, endedAt: t, updatedAt: t })
              .where(eq(meetings.conversationId, m.conversationId))
              .run();
            // The meeting's version raised (a translated meeting's read is whole — RE1).
            this.bump(m.conversationId);
            ended = true;
          }
        })
        .immediate();
      // Its held words went in with the meeting's end (committed now).
      if (ended) {
        this.held.delete(m.conversationId);
        this.replaced.delete(m.conversationId);
        this.loudRooms.delete(m.conversationId);
      }
      if (ended || missing.length) this.changed(m.conversationId);
      if (ended)
        logEvent(this.o.log, "info", "meeting.ended", {
          conversationId: m.conversationId,
          count: m.expectedLastSeq ?? 0,
          ...(this.pieces(m.conversationId).some((p) => p.status === "missing")
            ? { meetingCode: "meeting_piece_missing" as const }
            : {}),
        });
    }
  }

  /**
   * The next step on the whole server: the oldest recording meeting's next one, in order; then (stage ④) the final
   * pass of the oldest meeting waiting for it.
   */
  private nextJob(): Job | FinalJob | undefined {
    if (!this.o.switch.enabled()) return undefined;
    for (const m of this.working()) {
      if (!this.o.allowed(m.ownerId) || this.ending(m)) continue;
      const { next } = this.remaining(m, this.placed(this.pieces(m.conversationId)));
      if (next && !this.stale.has(jobKey(next))) return next;
    }
    const waiting = this.o.db
      .select()
      .from(meetings)
      .where(and(eq(meetings.status, "finalizing"), isNull(meetings.finalPass)))
      .orderBy(asc(meetings.startedAt))
      .all();
    const m = waiting.find(
      (x) =>
        !this.keptPending.has(x.conversationId) &&
        !this.ending(x) &&
        !this.stale.has(`final:${x.conversationId}`),
    );
    return m ? { kind: "final", meeting: m } : undefined;
  }

  private stillOn(meetingId: string, signal: AbortSignal): boolean {
    if (signal.aborted) return false;
    const m = this.get(meetingId);
    // Still on, the switch too, and its owner still allowed (a permission taken back mid-step: nothing is stored).
    if (!m || !(OPEN as readonly string[]).includes(m.status) || this.ending(m) || !this.o.switch.enabled())
      return false;
    if (this.o.allowed(m.ownerId)) return true;
    // Decided here (review r9, rule F): the stop in the ledger at once, not left to the next pass.
    this.requestEnd(meetingId, { kind: "stop", code: "meeting_not_allowed" });
    return false;
  }

  private workdir(): string {
    const root = storagePaths(this.o.dataDir).meetingScratch;
    fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
    if (!plainFolder(root)) throw new Error("meeting scratch is not a plain folder");
    const dir = path.join(root, crypto.randomUUID());
    fs.mkdirSync(dir, { mode: 0o700 });
    const real = fs.realpathSync.native(dir);
    const f = workFolders(real);
    fs.mkdirSync(f.in, { mode: 0o700 });
    fs.mkdirSync(f.out, { mode: 0o700 });
    return real;
  }

  private async runJob(job: Job | FinalJob): Promise<void> {
    if (job.kind === "final") return this.runFinal(job);
    const meetingId = job.meeting.conversationId;
    const stop = new AbortController();
    this.current = { meetingId, stop, final: false };
    let workdir: string | undefined;
    const started = this.now();
    // A step that hangs (a model that never answers) ends instead of holding the slot.
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      stop.abort();
    }, this.limits.stepTimeoutMs);
    try {
      // Read inside the step (PR #278 replan RP1): a reading that throws is the step's failure, handled below.
      const ready = this.o.state();
      if (ready.state !== "available") {
        // The audio set went (uninstalled meanwhile): nothing can be transcribed — stopped like a failure.
        this.stop(meetingId, "meeting_interrupted");
        return;
      }
      // The owner's permission now, not when the meeting started (review r1 P1-5).
      if (!this.o.allowed(job.meeting.ownerId)) {
        this.stop(meetingId, "meeting_not_allowed");
        return;
      }
      workdir = this.workdir();
      this.workdirNow = workdir;
      if (job.kind === "piece") await this.piece(job, ready.env, workdir, stop.signal);
      else if (job.kind === "flush") await this.flush(job, ready.env, workdir, stop.signal);
      else await this.speakers(job, ready.env, workdir, stop.signal);
    } catch (e) {
      if (!stop.signal.aborted) {
        // Anything unexpected: the words' step fails (never retried in a loop); a speaker step leaves no speakers.
        if (job.kind === "speakers") this.labelled(job, undefined);
        else this.failPiece(job.row, "meeting_stt_failed", {});
        logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId: meetingId, err: e });
      }
    } finally {
      clearTimeout(deadline);
      try {
        // The time limit's result written — a write that fails leaves the step's state as it is (the next tick).
        if (timedOut) {
          if (job.kind === "speakers") this.labelled(job, undefined);
          // Decided (review r8, rule F): in the ledger with the IDs in hand, nothing read first — its write checks
          // the piece is still in the step that ran out of time.
          else
            this.failPiece(job.row, "meeting_stt_failed", {}, job.kind === "piece" ? "transcribing" : "cut");
        }
      } catch (e) {
        logEvent(this.o.log, "warn", "meeting.step_failed", { conversationId: meetingId, err: e });
      } finally {
        // Always (PR #278 review r5 P1): the step's folder removed — a removal refused is the sweep's next tick, the
        // folder no longer anyone's — and the slot's step released.
        if (workdir) removeTree(workdir);
        this.workdirNow = undefined;
        if (this.current?.stop === stop) this.current = undefined;
        this.changed(meetingId);
        logEvent(this.o.log, "info", "meeting.step", {
          conversationId: meetingId,
          meetingSeq: job.row.seq,
          durationMs: this.now() - started,
        });
      }
    }
  }

  /**
   * A piece (or its tail) that could not be transcribed on this Mac (확정 사항 4): the meeting is stopped with that
   * code — what was transcribed stays, nothing more is taken or transcribed. A piece's words that failed: the piece
   * `failed`. Its tail that failed (or whose sound cannot be read): the piece keeps its words and its cut — the
   * transcript says how far it really got — and carries the code (review r2 P1-3).
   */
  private failPiece(
    row: Placed,
    code: MeetingCode,
    set: Partial<Pick<PieceRow, "offsetMs" | "durationMs">>,
    only?: "transcribing" | "cut",
  ): void {
    // In the ledger (RE1) with the piece's failure: written now, or — the database refused for now — on the next
    // tick, before anything of the meeting runs again (never decoded in a loop).
    this.requestEnd(row.meetingId, { kind: "stop", code, row, set, ...(only ? { only } : {}) });
  }

  private async piece(
    job: Extract<Job, { kind: "piece" }>,
    env: Extract<AudioState, { state: "available" }>["env"],
    workdir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { meeting, row, prev } = job;
    const meetingId = meeting.conversationId;
    const dir = storagePaths(this.o.dataDir).meetingDir(meetingId);
    const f = workFolders(workdir);
    const began = performance.now();
    this.o.db
      .update(meetingPieces)
      .set({ status: "transcribing", updatedAt: this.now() })
      .where(and(eq(meetingPieces.id, row.id), eq(meetingPieces.status, "received")))
      .run();
    this.changed(meetingId);
    // 1. The piece as it came, checked against its hash, into the step's input folder; ffmpeg decodes it there.
    const input = path.join(f.in, "input.webm");
    let fd: number;
    try {
      fd = fs.openSync(pieceFile(dir, row.seq), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    } catch {
      return this.failPiece(row, "meeting_decode_failed", {});
    }
    try {
      const same = await writeInputCopy(fd, input, row.bytes ?? -1, row.sha256 ?? "");
      // Stopped while the piece was copied (#382): its end is decided already — nothing decoded, no failure added.
      if (!this.stillOn(meetingId, signal)) return;
      if (!same) return this.failPiece(row, "meeting_decode_failed", {});
    } finally {
      fs.closeSync(fd);
    }
    // ffmpeg decodes no more than a piece may be plus a second (review r1 P2-4): a longer one is told by its length.
    const maxS = this.limits.pieceSeconds + MEETING_LIMITS.pieceSlackSeconds;
    const conv = await untilStopped(
      this.o.runner.convert({ env, workdir, input, maxSeconds: maxS + 1 }, signal),
      signal,
    );
    if (signal.aborted) return;
    // A decoder's failure is decided (review r9, rule F): in the ledger before anything more is read — its write checks
    // the piece is still being transcribed; an earlier intent of the meeting wins.
    if (!conv.ok) return this.failPiece(row, "meeting_decode_failed", {}, "transcribing");
    if (!this.stillOn(meetingId, signal)) return;
    // Its length (from the WAV's header) and its size before it is read whole.
    const size = fs.lstatSync(conv.wav, { throwIfNoEntry: false })?.size ?? Infinity;
    if (conv.seconds > maxS || size > msBytes((maxS + 1) * 1000) + 64 * 1024)
      return this.failPiece(row, "meeting_piece_too_long", {});
    const pcm = readWavPcm(conv.wav);
    if (!pcm) return this.failPiece(row, "meeting_decode_failed", {});
    const durationMs = bytesMs(pcm.length);
    if (durationMs > maxS * 1000) return this.failPiece(row, "meeting_piece_too_long", {});
    fs.rmSync(pcmFile(dir, row.seq), { force: true });
    fs.writeFileSync(pcmFile(dir, row.seq), pcm, { flag: "wx", mode: 0o600 });
    const offsetMs = row.at;
    // Its verified length counts once, now — apart from its words (a recording shown while its last piece is still
    // transcribed has its full length — review r6).
    const counted = this.o.db.$client.transaction(() => {
      const now = this.o.db.select().from(meetingPieces).where(eq(meetingPieces.id, row.id)).get();
      if (!now || now.status !== "transcribing") return "gone" as const;
      if (now.durationMs !== null) return "before" as const;
      this.o.db
        .update(meetingPieces)
        .set({ offsetMs, durationMs, updatedAt: this.now() })
        .where(eq(meetingPieces.id, row.id))
        .run();
      this.o.db
        .update(meetings)
        .set({ recordedMs: sql`${meetings.recordedMs} + ${durationMs}`, updatedAt: this.now() })
        .where(eq(meetings.conversationId, meetingId))
        .run();
      return "now" as const;
    })();
    if (counted === "gone") return;
    this.changed(meetingId);
    // Counted before (a step of it ran already and its end was never written): stopped, its length kept — never
    // decoded again in a loop (review r7).
    if (counted === "before") return this.failPiece(row, "meeting_interrupted", {});

    // 2. The unit: the tail of the piece before (from its quiet point) and this piece up to its own quiet point. A
    //    tail that is due but cannot be read is that piece's failure (its sound is gone), never an empty tail.
    let carryPcm: Buffer | undefined;
    if (prev && prev.status === "done" && prev.cutMs !== null) {
      const carry = readPlain(pcmFile(dir, prev.seq));
      if (!carry) return this.failPiece(prev, "meeting_decode_failed", {});
      carryPcm = carry.subarray(Math.min(carry.length, msBytes(prev.cutMs)));
    }
    const last = meeting.expectedLastSeq === row.seq;
    const cutMs = last
      ? undefined
      : quietestCut(pcm, { lookMs: MEETING_LIMITS.cutLookMs, windowMs: MEETING_LIMITS.cutWindowMs });
    const unit = Buffer.concat([
      carryPcm ?? Buffer.alloc(0),
      pcm.subarray(0, cutMs === undefined ? pcm.length : msBytes(cutMs)),
    ]);
    const unitStartMs = carryPcm && prev ? prev.at + prev.cutMs! : offsetMs;

    // 3. Whisper on this Mac — a failure is the piece's (no outside fallback for a meeting). #282: only a unit with
    //    speech is sent, up to 0.5 s after its last speech (`toSend` — cut at its end only, so Whisper's times stay
    //    the unit's); one without is done with no sentence, its length, cut and
    //    place as they are. A said "감사합니다." stays: the list of invented phrases is only for a unit with nothing
    //    but buried voices (`heard`, #465).
    let segments: Segment[] = [];
    const { sound, murmur, alone } = await this.toSend(meetingId, unit, env, workdir, signal);
    if (!this.stillOn(meetingId, signal)) return;
    if (sound.length) {
      // Whisper's times past the sound sent are its own invention: cut or dropped there.
      const sentMs = bytesMs(sound.length);
      const wav = path.join(f.out, "unit.wav");
      fs.writeFileSync(wav, wavOf(sound), { flag: "wx", mode: 0o600 });
      const words = await untilStopped(
        this.o.runner.transcribe(
          {
            env,
            workdir,
            wav,
            language: sttLanguage(meeting),
            threshold: AUDIO_LIMITS.threshold.default,
            ...(alone.length ? { again: alone.map((x) => [x.from / RATE, x.to / RATE] as const) } : {}),
          },
          signal,
        ),
        signal,
      );
      if (!this.stillOn(meetingId, signal)) return;
      fs.rmSync(wav, { force: true });
      if (!words.ok) return this.failPiece(row, "meeting_stt_failed", { offsetMs, durationMs });
      // #287: under 자동 감지, the language Whisper detected for this unit, on each of its segments.
      const lang = meeting.sourceLang === "auto" ? words.language : undefined;
      const placed = (x: Parameters<typeof placeSegments>[0]) =>
        placeSegments(x, 0, sentMs).map((s) => ({
          ...s,
          text: s.text.slice(0, MEETING_LIMITS.segmentChars),
        }));
      const own = placed(heard(words.segments, murmur));
      // #465: the short words it left out go in where they were said; its own stay as they are, in their order. None
      // of them when one could part a known value from itself (`mayInsert`, by the values registered when it is asked).
      const missed = missedWords(own, alone, (words.again ?? []).map(placed));
      const at = missed.map((x) => {
        const i = own.findIndex((s) => s.start > x.start);
        return i < 0 ? own.length : i;
      });
      const texts = own.map((s) => s.text);
      const withShort = () =>
        missed.length && mayInsert(this.held.get(meetingId), texts, at)
          ? [...own, undefined].flatMap((s, i) => [
              ...missed.filter((_, k) => at[k] === i),
              ...(s ? [s] : []),
            ])
          : own;
      // #653: speech these words leave out, transcribed once more by itself. They are settled first, and settled again
      // after it (a value may have been registered meanwhile): only when they are the same may it go in between them, and
      // not when it may bear on how the next unit is masked (`mayAdd`, by the values registered then). Nothing is awaited
      // from there until `store` is done.
      let all = withShort();
      const back = murmur
        ? undefined
        : await this.unsaidWords(meeting, sound, all, words.language, env, workdir, signal, began);
      if (!this.stillOn(meetingId, signal)) return;
      const had = all.length;
      all = withShort();
      if (back && all.length === had) {
        const i = all.findIndex((s) => s.start >= back.to);
        const place = i < 0 ? all.length : i;
        const plain = all.map((s) => s.text);
        if (
          mayAdd(
            this.held.get(meetingId),
            plain,
            place,
            back.words.map((w) => w.text),
          ) &&
          // By the clock, not its timer: an answer can come, and be looked at, before a timer that is due has run.
          performance.now() - began < this.limits.unsaidEndMs
        )
          all = [...all.slice(0, place), ...back.words, ...all.slice(place)];
      }
      segments = all.map((s) => ({
        ...s,
        start: s.start + unitStartMs,
        end: s.end + unitStartMs,
        speaker: null,
        ...(lang ? { lang } : {}),
      }));
    }

    // 4. Stored with the secrets out — scrubbed together with the piece before (a secret said across the cut). Its
    //    speakers are the next step (left in its state until they are stored).
    const stored = this.store(meetingId, row, prev, segments, {
      status: "done",
      offsetMs,
      durationMs,
      unitStartMs,
      cutMs: cutMs ?? null,
      errorCode: null,
    });
    if (!stored) return;
    // #286 (RT1): piece `row.seq` is confirmed — everything provisional of it and of the pieces before goes.
    this.liveGuard(() => this.liveCommitted(meetingId, row.seq));
    logEvent(this.o.log, "info", "meeting.piece_done", {
      conversationId: meetingId,
      meetingSeq: row.seq,
      count: segments.length,
    });
  }

  /**
   * What of a confirmed unit goes to Whisper — nothing: an empty buffer. The speech check's part (`speechInput`, #282),
   * and where there is still sound after it (#465: a faint voice, or one the noise around it hides from the check),
   * the speaker model is asked whether a voice is in it: then up to that voice. The second look only ever adds: when
   * it fails in any way, the check's part stands. A stop meanwhile is the caller's to see (`stillOn`), before anything
   * is transcribed. `murmur`: the check found nothing to send and no voice stands out — only buried ones (`loud_room`).
   * `alone`: the short words standing alone in it (#465). What goes is settled before they are asked about — in a
   * question of their own where the one above silenced them.
   */
  private async toSend(
    meetingId: string,
    unit: Buffer,
    env: Extract<AudioState, { state: "available" }>["env"],
    workdir: string,
    signal: AbortSignal,
  ): Promise<{ sound: Buffer; murmur: boolean; alone: Alone[] }> {
    if (bytesMs(unit.length) < 100) return { sound: Buffer.alloc(0), murmur: false, alone: [] };
    const sure = speechInput(unit, this.o.speech)?.speech.keep ?? 0;
    const rest = restOf(unit, sure);
    let keep = sure;
    let murmur = false;
    const voicesIn = (copy: Buffer) => this.voicesIn(copy, env, workdir, signal);
    const turns = rest && (await voicesIn(rest));
    if (turns) {
      const clear = withVoices(unit, sure, turns);
      keep = this.loudRooms.has(meetingId) ? withVoices(unit, sure, turns, true) : clear;
      murmur = keep > 0 && !clear;
    }
    const short = aloneIn(unit).filter((a) => a.end <= keep);
    let own = turns;
    if (short.some((a) => !rest || a.from < sure)) {
      if (!this.stillOn(meetingId, signal)) return { sound: Buffer.alloc(0), murmur, alone: [] };
      const copy = restOf(unit, sure, short);
      own = copy && (await voicesIn(copy));
    }
    const alone = saidAlone(unit, short, own ?? []);
    return { sound: unit.subarray(0, keep * 2), murmur, alone };
  }

  /** The voices the speaker model hears in this sound; undefined: no answer, whatever failed. */
  private async voicesIn(
    sound: Buffer,
    env: Extract<AudioState, { state: "available" }>["env"],
    workdir: string,
    signal: AbortSignal,
  ): Promise<Turn[] | undefined> {
    try {
      const wav = path.join(workFolders(workdir).out, "check.wav");
      fs.writeFileSync(wav, wavOf(sound), { flag: "wx", mode: 0o600 });
      const d = await untilStopped(
        this.o.runner.diarize({ env, workdir, wav, language: null, ...RECHECK }, signal),
        signal,
      );
      // Gone before its answer counts; one that cannot be removed goes with the step's folder.
      fs.rmSync(wav, { force: true });
      return d.ok ? d.turns : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * #653: the words of the first stretch of speech a unit's words (`said`) leave out (`unsaid`), transcribed as a sound
   * of its own: Whisper's first answer only, and only what it is sure of (`again`). Undefined — the unit's words stand
   * as they are — when there is none, anything fails, or its own time is up (`unsaidEndMs`): that ends this look alone,
   * never the step (`signal`: the meeting's stop, the step's limit).
   */
  private async unsaidWords(
    meeting: MeetingRow,
    sound: Buffer,
    said: readonly { start: number; end: number; text: string }[],
    language: string | undefined,
    env: Extract<AudioState, { state: "available" }>["env"],
    workdir: string,
    signal: AbortSignal,
    began: number,
  ): Promise<{ to: number; words: { start: number; end: number; text: string }[] } | undefined> {
    const gap = (this.o.unsaid ?? unsaid)(sound, said);
    const left = this.limits.unsaidEndMs - (performance.now() - began);
    if (!gap || left < this.limits.unsaidLeastMs) return undefined;
    const { from, to } = gap;
    const part = sound.subarray(msBytes(from), msBytes(to));
    const wav = path.join(workFolders(workdir).out, "unsaid.wav");
    const own = new AbortController();
    const timer = setTimeout(() => own.abort(), left);
    const both = AbortSignal.any([signal, own.signal]);
    try {
      if (!mostlyVoice((await this.voicesIn(part, env, workdir, both)) ?? [], to - from)) return undefined;
      if (both.aborted || !this.stillOn(meeting.conversationId, signal)) return undefined;
      fs.writeFileSync(wav, wavOf(part), { flag: "wx", mode: 0o600 });
      const r = await untilStopped(
        this.o.runner.transcribe(
          {
            env,
            workdir,
            wav,
            language: sttLanguage(meeting) ?? language ?? null,
            threshold: AUDIO_LIMITS.threshold.default,
            again: [[0, (to - from) / 1000]],
          },
          both,
        ),
        both,
      );
      if (both.aborted || !r.ok || r.again?.length !== 1) return undefined;
      const words = placeSegments(r.again[0]!, from, to - from)
        .filter((w) => /[\p{L}\p{N}]/u.test(w.text))
        .map((w) => ({ ...w, text: w.text.slice(0, MEETING_LIMITS.segmentChars) }));
      return plausible(words, to - from) ? { to, words } : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      try {
        fs.rmSync(wav, { force: true });
      } catch {
        // It goes with the step's folder.
      }
    }
  }

  /** The tail after a piece's quiet point, transcribed on its own (nothing came after it to carry it). */
  private async flush(
    job: Extract<Job, { kind: "flush" }>,
    env: Extract<AudioState, { state: "available" }>["env"],
    workdir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { meeting, row } = job;
    const meetingId = meeting.conversationId;
    const dir = storagePaths(this.o.dataDir).meetingDir(meetingId);
    const pcm = readPlain(pcmFile(dir, row.seq));
    // Its sound gone (unreadable): the tail failed — the piece keeps its words and its real end (review r2 P1-3).
    if (!pcm) return this.failPiece(row, "meeting_decode_failed", {});
    const cut = row.cutMs!;
    const tail = pcm.subarray(Math.min(pcm.length, msBytes(cut)));
    let segments: Segment[] = [];
    // #282: the same rule as a piece's unit (`toSend`). None: no call — the piece keeps its words, its cut cleared below.
    const { sound, murmur } = await this.toSend(meetingId, tail, env, workdir, signal);
    if (!this.stillOn(meetingId, signal)) return;
    if (sound.length) {
      const sentMs = bytesMs(sound.length);
      const wav = path.join(workFolders(workdir).out, "unit.wav");
      fs.writeFileSync(wav, wavOf(sound), { flag: "wx", mode: 0o600 });
      const words = await untilStopped(
        this.o.runner.transcribe(
          { env, workdir, wav, language: sttLanguage(meeting), threshold: AUDIO_LIMITS.threshold.default },
          signal,
        ),
        signal,
      );
      if (!this.stillOn(meetingId, signal)) return;
      if (!words.ok) return this.failPiece(row, "meeting_stt_failed", {});
      const live = this.get(meetingId)?.liveSpeakers ?? emptySpeakers();
      const lang = meeting.sourceLang === "auto" ? words.language : undefined;
      segments = placeSegments(heard(words.segments, murmur), row.at + cut, sentMs).map((s) => ({
        ...s,
        text: s.text.slice(0, MEETING_LIMITS.segmentChars),
        speaker: speakerOf(live.turns, s.start, s.end),
        ...(lang ? { lang } : {}),
      }));
    }
    // #286 (RT1): the tail after the cut stored (words or none): piece `row.seq` and those before are confirmed.
    if (this.store(meetingId, row, undefined, segments, { cutMs: null }, true))
      this.liveGuard(() => this.liveCommitted(meetingId, row.seq));
  }

  /**
   * Writes a piece's new segments (appended to its own when `append`) and fields, known secrets out (`maskStream`,
   * meetings/redact.ts — replan 2 after review r4): the unit's words are joined to the meeting's held characters and
   * masked as one text with `knownMasks`; all but the new last `HOLD` characters are appended to the segments they
   * belong to (this row's, or earlier rows' for the held ones); those stay held in memory. Stored text is only ever
   * appended to. Only while the meeting still has the work and the row is still the one this step took. False when
   * nothing was written. One synchronous step: no rescrub or registration runs inside it.
   */
  private store(
    meetingId: string,
    row: Placed,
    _prev: Placed | undefined,
    segments: Segment[],
    set: Partial<
      Pick<PieceRow, "status" | "offsetMs" | "durationMs" | "unitStartMs" | "cutMs" | "errorCode">
    >,
    append = false,
  ): boolean {
    void _prev;
    const t = this.now();
    // The new held words replace the old ones only once this transaction committed (review r5): a step that fails
    // and rolls back keeps the words held before.
    let held: Held | undefined;
    const ok = this.o.db.$client
      .transaction(() => {
        const m = this.get(meetingId);
        if (!m || !(OPEN as readonly string[]).includes(m.status)) return false;
        // Being ended (RE1): nothing more stored — the stop judges the words as they were.
        if (this.ending(m)) return false;
        const now = this.o.db.select().from(meetingPieces).where(eq(meetingPieces.id, row.id)).get();
        if (!now || (append ? now.status !== "done" : now.status !== "transcribing")) return false;
        const own = append ? (now.segments ?? []) : [];
        const r = maskStream(
          this.held.get(meetingId),
          segments.map((x, i) => ({ rowId: row.id, index: own.length + i, raw: x.text })),
          false,
        );
        // PR #346 r6: this row's words (what is not held) put into its segments before anything is decided — the row
        // stored once, with its text (never a replacement made of empty words and then added to); words of earlier
        // rows (held there before) appended to those.
        const segs = [...own.map((x) => ({ ...x })), ...segments.map((x) => ({ ...x, text: "" }))];
        MeetingService.addWords(
          segs,
          r.writes.filter((w) => w.rowId === row.id),
          this.marksOf(meetingId, row.id),
        );
        const v = this.bump(meetingId);
        this.o.db
          .update(meetingPieces)
          .set({ ...set, segments: this.storedSegs(meetingId, row.id, segs), version: v, updatedAt: t })
          .where(eq(meetingPieces.id, row.id))
          .run();
        this.appendWords(
          meetingId,
          r.writes.filter((w) => w.rowId !== row.id),
          v,
          t,
        );
        held = r.held;
        return true;
      })
      .immediate();
    if (ok && held) this.held.set(meetingId, held);
    return ok;
  }

  /** The speakers of the window ending at this piece's end (its last 180 s): Nemotron, then the numbers carried over. */
  private async speakers(
    job: Extract<Job, { kind: "speakers" }>,
    env: Extract<AudioState, { state: "available" }>["env"],
    workdir: string,
    signal: AbortSignal,
  ): Promise<void> {
    const meetingId = job.meeting.conversationId;
    const endMs = job.row.at + (job.row.durationMs ?? 0);
    const dir = storagePaths(this.o.dataDir).meetingDir(meetingId);
    const from = Math.max(0, endMs - MEETING_LIMITS.speakerWindowSeconds * 1000);
    const rows = this.placed(this.pieces(meetingId));
    const buf = Buffer.alloc(msBytes(endMs - from));
    for (const r of rows) {
      const end = r.at + (r.durationMs ?? 0);
      if (end <= from || r.at >= endMs || r.durationMs === null) continue;
      const pcm = readPlain(pcmFile(dir, r.seq));
      if (!pcm) continue;
      const skip = Math.max(0, msBytes(from - r.at));
      const to = Math.max(0, msBytes(r.at - from));
      pcm.copy(buf, to, Math.min(pcm.length, skip), Math.min(pcm.length, skip + (buf.length - to)));
    }
    const wav = path.join(workFolders(workdir).out, "window.wav");
    fs.writeFileSync(wav, wavOf(buf), { flag: "wx", mode: 0o600 });
    const d = await untilStopped(
      this.o.runner.diarize(
        { env, workdir, wav, language: "ko", threshold: AUDIO_LIMITS.threshold.default },
        signal,
      ),
      signal,
    );
    if (!this.stillOn(meetingId, signal)) return;
    if (!d.ok) {
      logEvent(this.o.log, "warn", "meeting.speakers_failed", {
        conversationId: meetingId,
        meetingCode: "meeting_stt_failed",
      });
      return this.labelled(job, undefined);
    }
    this.labelled(
      job,
      d.turns.map((x) => ({
        speaker: x.speaker,
        start: from + Math.round(x.start * 1000),
        end: Math.min(endMs, from + Math.round(x.end * 1000)),
      })),
    );
  }

  /**
   * The speaker step of a piece done: its window's turns stitched in and the words without speakers labelled — or,
   * with none (Nemotron failed or hung), the window marked labelled without speakers, so the step is not left as
   * work. Only while the meeting still has the work.
   */
  private labelled(job: Extract<Job, { kind: "speakers" }>, turns: Turn[] | undefined): void {
    const meetingId = job.meeting.conversationId;
    const endMs = job.row.at + (job.row.durationMs ?? 0);
    const from = Math.max(0, endMs - MEETING_LIMITS.speakerWindowSeconds * 1000);
    const t = this.now();
    this.o.db.$client
      .transaction(() => {
        const m = this.get(meetingId);
        if (!m || !(OPEN as readonly string[]).includes(m.status)) return;
        // Being ended (RE1): nothing more stored.
        if (this.ending(m)) return;
        const before = m.liveSpeakers ?? emptySpeakers();
        // Tried up to the window's end either way; labelled (`until`) only by a window that answered — the next
        // window then labels the stretch a failed one left (review r3).
        const tried = Math.max(before.tried ?? 0, endMs);
        const state: SpeakerState = turns
          ? { ...stitchWindow(before, turns, from, endMs), tried }
          : { ...before, tried };
        let v: number | undefined;
        if (turns)
          for (const r of this.pieces(meetingId)) {
            if (r.status !== "done" || !r.segments?.length) continue;
            let changed = false;
            const segs = r.segments.map((s) => {
              if (s.speaker !== null || s.end <= from || s.start >= endMs) return s;
              const sp = speakerOf(state.turns, s.start, s.end);
              if (sp === null) return s;
              changed = true;
              return { ...s, speaker: sp };
            });
            if (!changed) continue;
            v ??= this.bump(meetingId);
            this.o.db
              .update(meetingPieces)
              .set({ segments: this.storedSegs(meetingId, r.id, segs), version: v, updatedAt: t })
              .where(eq(meetingPieces.id, r.id))
              .run();
          }
        this.o.db
          .update(meetings)
          .set({ liveSpeakers: state, updatedAt: t })
          .where(eq(meetings.conversationId, meetingId))
          .run();
      })
      .immediate();
  }

  // ---- #286: provisional lines — receiving, scheduling, the resident worker, discarding ----

  /**
   * The checks of a live frame, before its body is read and again right before it is buffered (Q3): the service
   * running and its start judged, a worker to make lines with, the meeting there, the session's tab, the switch on, the
   * owner still allowed (else its lines go — the recording's own path stops it), `recording` and not being ended, its
   * provisional lines not turned off. Nothing here touches the confirmed path (no piece number, no `lastPieceAt`).
   * The request's own sign-in and the owner's write access are the route's (`accessStillHolds`).
   */
  private liveCheck(conversationId: string, token: string | undefined): MeetingRow {
    if (!this.started || this.closed || this.bootPending())
      throw new MeetingRefusal("meeting_unavailable", 503);
    const m = this.get(conversationId);
    if (!m) throw new MeetingRefusal("not_found", 404);
    if (!this.sessionOk(m, token)) throw new MeetingRefusal("meeting_session_mismatch", 403);
    if (!this.o.switch.enabled()) throw new MeetingRefusal("meeting_disabled", 403);
    if (!this.o.allowed(m.ownerId)) {
      this.liveDiscard(conversationId);
      throw new MeetingRefusal("meeting_not_allowed", 403);
    }
    if (m.status !== "recording" || this.ending(m)) throw new MeetingRefusal("meeting_not_recording", 409);
    if (!this.o.liveWorker || this.liveOff.has(conversationId))
      throw new MeetingRefusal("meeting_live_off", 409);
    return m;
  }

  /**
   * A frame's place is one this recording can have (P5): the piece being recorded at most (a few for uploads on their
   * way), a place inside a piece, and its place in the tab's sample stream.
   */
  private liveFrameOk(
    conversationId: string,
    seq: number,
    sample: number,
    at: number,
  ): "ok" | "bad" | "ahead" {
    if (!Number.isInteger(seq) || seq < 1 || seq > MEETING_MAX_PIECES) return "bad";
    if (!Number.isInteger(sample) || sample < 0 || sample >= PIECE_SAMPLES_MAX) return "bad";
    if (!Number.isSafeInteger(at) || at < 0) return "bad";
    const top = this.o.db
      .select({ n: sql<number>`max(${meetingPieces.seq})` })
      .from(meetingPieces)
      .where(eq(meetingPieces.meetingId, conversationId))
      .get();
    // Further than the pieces received allow (their uploads are late): this frame only — the next one is judged anew
    // (PR #293 r4: never the end of the tab's sending).
    return seq <= (top?.n ?? 0) + 3 ? "ok" : "ahead";
  }

  /**
   * Before a live frame's body is read (Q3): every check, its place, its declared size (at most
   * `MEETING_LIVE.frameBytesMax`, even, not empty), then its budgets taken (`LiveGate`) — given back by `liveDone`.
   */
  liveAdmit(
    conversationId: string,
    token: string | undefined,
    frame: { seq: number; sample: number; at: number },
    declared: number | undefined,
  ): LiveTicket {
    const m = this.liveCheck(conversationId, token);
    const place = this.liveFrameOk(conversationId, frame.seq, frame.sample, frame.at);
    if (place === "bad") throw new MeetingRefusal("meeting_live_frame", 400);
    if (place === "ahead") throw new MeetingRefusal("meeting_live_ahead", 409);
    if (declared !== undefined) {
      if (declared > MEETING_LIVE.frameBytesMax) throw new MeetingRefusal("meeting_live_frame", 413);
      if (declared === 0 || declared % 2) throw new MeetingRefusal("meeting_live_frame", 400);
    }
    const g = this.liveGate.admit(conversationId, m.recorderSession, declared ?? MEETING_LIVE.frameBytesMax);
    if (!g.ok) throw new MeetingRefusal(g.code, g.status);
    return g.ticket;
  }

  /**
   * A live frame's body, read whole (Q3): every check again — and the frame not cut off by a discard meanwhile — then
   * into the meeting's tail (its order, gaps and confirmed parts decided there).
   */
  liveTake(
    ticket: LiveTicket,
    token: string | undefined,
    frame: { seq: number; sample: number; at: number; reset?: boolean },
    pcm: Buffer,
  ): Extract<FrameResult, { ok: true }> {
    if (ticket.abort.signal.aborted) throw new MeetingRefusal("meeting_not_recording", 409);
    const id = ticket.meetingId;
    this.liveCheck(id, token);
    if (!pcm.length || pcm.length % 2 || pcm.length > MEETING_LIVE.frameBytesMax)
      throw new MeetingRefusal("meeting_live_frame", 400);
    if (frame.sample + pcm.length / 2 > PIECE_SAMPLES_MAX)
      throw new MeetingRefusal("meeting_live_frame", 400);
    const tail = this.liveTail(id);
    const r = tail.frame(frame.seq, frame.sample, frame.at, pcm, this.now(), frame.reset === true);
    if (!r.ok) throw new MeetingRefusal(r.code, 409);
    if (r.gap) {
      // #300 (A2, PR #302 r1): the tail started over — its provisional translation and the call under way go now.
      this.liveGuard(() => this.translator?.liveReset(id));
      logEvent(this.o.log, "info", "meeting.live_gap", { conversationId: id, count: tail.gaps });
      // Its lines started over (RT2): the stream shows that at once (#286 stage 2).
      this.changed(id);
    }
    return r;
  }

  /** A live frame ended (taken, refused or cut off): its budgets back — the bytes it consumed stay counted. */
  liveDone(ticket: LiveTicket, consumed: number): void {
    this.liveGate.release(ticket, consumed);
  }

  /**
   * A meeting's tail, made when it has none — knowing the pieces confirmed already (PR #293 r4: the highest piece stored
   * done, so a tail made again after a drop never takes their late frames). Throws when that cannot be read.
   */
  private liveTail(conversationId: string): LiveTail {
    let tail = this.liveTails.get(conversationId);
    if (!tail) {
      const done = this.o.db
        .select({ n: sql<number | null>`max(${meetingPieces.seq})` })
        .from(meetingPieces)
        .where(and(eq(meetingPieces.meetingId, conversationId), eq(meetingPieces.status, "done")))
        .get()?.n;
      tail = new LiveTail();
      // Its calls in the meeting's source language (#287: fixed for the meeting; `auto` detected).
      const m = this.get(conversationId);
      if (m) tail.language = sttLanguage(m);
      if (done) tail.commit(done);
      this.liveTails.set(conversationId, tail);
    }
    return tail;
  }

  /**
   * The provisional lines of a meeting for display (#286 — the page shows them in stage B, after the confirmed transcript,
   * in order — RT3: no meeting time): each line's raw text (masking is the reader's, with the held words — Q6). `gaps`:
   * how often what came live started over; `off`: lines turned off for this meeting. Undefined when it has none. Never
   * stored, never in the model's reads.
   */
  provisionalFor(conversationId: string): { lines: string[]; gaps: number; off: boolean } | undefined {
    const tail = this.liveTails.get(conversationId);
    if (!tail?.heard())
      return this.liveOff.has(conversationId) ? { lines: [], gaps: 0, off: true } : undefined;
    return { lines: tail.lines.map((l) => l.text), gaps: tail.gaps, off: false };
  }

  /**
   * The provisional lines to show now (#286 stage 2: the live stream's), raw — masked by the reader with the held words
   * (Q6) — and whether they are off for this meeting. None while they may not be shown (`liveState`, which reads the
   * meeting — a reading that fails: none). Never throws.
   */
  private provisionalLines(conversationId: string): {
    lines: string[];
    off: boolean;
    /** #300 (A1): where in the joined text its translation may begin (past every line shown before it was asked for). */
    from: number;
    /** #300 (A1): where the lines the last shown answer recognized itself begin (before: kept from older answers). */
    observed: number;
    tail: LiveTail | undefined;
  } {
    const none = { lines: [], off: false, from: 0, observed: 0, tail: undefined };
    try {
      // Shown only while they may be (PR #293 r10): recording, no end asked for, the switch on, its owner's voice
      // permission — checked at this very read, not at the next tick. Off after too many failures: said so.
      if (this.liveState(conversationId, false) !== "on") return none;
      if (this.liveOff.has(conversationId)) return { ...none, off: true };
      const tail = this.liveTails.get(conversationId);
      const all = tail?.lines ?? [];
      const lines = all.map((l) => l.text);
      const base = this.liveFrom.get(conversationId);
      const k = base && base.tail === tail ? all.findIndex((l) => l.from >= base.at) : 0;
      const at = (k: number) =>
        k < 0
          ? meetingProvisionalText(lines).length
          : k === 0
            ? 0
            : meetingProvisionalText(lines.slice(0, k)).length + MEETING_PROVISIONAL_JOIN.length;
      const from = at(k);
      const observed = at(all.findIndex((l) => l.call !== undefined && l.call === tail?.calls));
      return { lines, off: false, from, observed, tail };
    } catch {
      return none;
    }
  }

  /**
   * A confirmed commit of piece `seq` stored (RT1): it and the pieces before are no longer provisional.
   */
  private liveCommitted(conversationId: string, seq: number): void {
    // Memory only (PR #293 r5): nothing is read on the confirmed path. A meeting with no tail yet gets the pieces it
    // knows confirmed from the database when its tail is made (its next frame or tick).
    const tail = this.liveTails.get(conversationId);
    if (!tail) return;
    tail.commit(seq);
    // #300 (A2): a commit withdraws the provisional translation (its words are confirmed lines now).
    this.translator?.liveCommitted(conversationId);
    this.changed(conversationId);
  }

  /**
   * A provisional hook on a confirmed path (PR #293 r5): whatever it throws is only the provisional lines' (logged), never
   * the confirmed step's — no confirmed state changes because of it.
   */
  private liveGuard(hook: () => void): void {
    try {
      hook();
    } catch (e) {
      try {
        logEvent(this.o.log, "warn", "meeting.live_failed", { err: e });
      } catch {
        // nothing more to do
      }
    }
  }

  /**
   * A meeting's provisional lines dropped (Q8 — the same idempotent drop for 회의 종료, an end intent, a deletion, the
   * switch, a permission taken back, the close): its tail's generation raised first (a call's answer finds nothing),
   * then its frames being received cut off, and a provisional step of it stopped at once (the worker's process group
   * killed — not a failure; PR #293 r1); the worker stopped once no meeting needs it. Its failures go with it. Memory
   * only: never reads, never throws.
   */
  private liveDiscard(conversationId: string, keepOff = false): void {
    const tail = this.liveTails.get(conversationId);
    if (tail) {
      tail.gen++;
      this.liveTails.delete(conversationId);
    }
    this.liveFrom.delete(conversationId);
    // #300 (A2): its provisional translation goes with it (a call under way answers into nothing).
    this.translator?.liveReset(conversationId);
    if (!keepOff) this.liveOff.delete(conversationId);
    this.liveGate.abort(conversationId);
    const run = this.liveRun;
    if (run?.meetingId === conversationId && !run.dropped) {
      run.dropped = true;
      void this.liveStopWorker();
    }
    if (tail?.heard()) this.changed(conversationId);
    this.liveSettle();
  }

  private liveDiscardAll(): void {
    for (const id of [...this.liveTails.keys()]) this.liveDiscard(id);
    this.liveOff.clear();
    // The first frame of a meeting has no tail until its body is in: every frame being received stops (review r1).
    this.liveGate.abortAll();
    void this.liveStopWorker();
  }

  /** A recording meeting has (or may soon have) live sound: it needs the worker (PR #293 r2: before its first frame). */
  private liveNeeded(): boolean {
    return this.liveTails.size > 0;
  }

  /** No meeting needs the worker and no step uses it: stopped. */
  private liveSettle(): void {
    if (!this.liveNeeded() && !this.liveRun && this.liveWorker) void this.liveStopWorker();
  }

  /**
   * The worker stopped — its process group killed. Resolves once its stop answered (its exit seen, or its deadline
   * passed: logged, `live_stop_unconfirmed`); its folder is removed, and a next generation may start, only once its
   * exit was really seen (Q5, PR #293 r1). Never throws.
   */
  private liveStopWorker(): Promise<void> {
    const w = this.liveWorker;
    if (!w) return this.liveStopped ?? Promise.resolve();
    const dir = this.liveDir;
    this.liveWorker = undefined;
    // Its tails' WAVs go with its folder.
    this.liveLeftWavs.clear();
    const gone: Promise<void> = w
      .exited()
      .catch(() => undefined)
      .then(() => {
        if (dir) removeTree(dir);
        if (this.liveDir === dir) this.liveDir = undefined;
      })
      .finally(() => {
        if (this.liveStopping === gone) this.liveStopping = undefined;
      });
    this.liveStopping = gone;
    const stopped: Promise<void> = w
      .stop()
      .then(
        (r) => {
          if (r === "timeout")
            logEvent(this.o.log, "warn", "meeting.live_failed", { meetingCode: "live_stop_unconfirmed" });
        },
        () => undefined,
      )
      .finally(() => {
        if (this.liveStopped === stopped) this.liveStopped = undefined;
      });
    this.liveStopped = stopped;
    return stopped;
  }

  /**
   * Confirmed work came while a provisional step holds the slot (Q2, PR #293 r1): the step is cancelled at once — its
   * answer dropped and the worker's process group killed (not a failure: the next start comes without a backoff); the
   * slot is free as soon as its stop answered, and the confirmed work is picked right then.
   */
  private liveYield(): void {
    const run = this.liveRun;
    if (!run || run.yieldedAt !== undefined) return;
    try {
      if (!this.nextJob()) return;
    } catch {
      return;
    }
    run.yieldedAt = this.now();
    this.liveYieldAt ??= run.yieldedAt;
    run.dropped = true;
    void this.liveStopWorker();
  }

  /** A meeting's lines may still be shown (right before an answer is: Q8) — never throws. */
  private liveShowable(conversationId: string): boolean {
    return this.liveState(conversationId) === "on";
  }

  /**
   * Whether a meeting's lines go on (`on`), are over (`off`), or cannot be told now (`unknown`: a reading that failed —
   * PR #293 r4: nothing is shown or called meanwhile, but its tail and the pieces it knows confirmed stay). Never throws.
   */
  private liveState(conversationId: string, withOff = true): "on" | "off" | "unknown" {
    if (this.closed || (withOff && this.liveOff.has(conversationId))) return "off";
    try {
      if (!this.o.switch.enabled()) return "off";
      const m = this.get(conversationId);
      return m && m.status === "recording" && !this.ending(m) && this.o.allowed(m.ownerId) ? "on" : "off";
    } catch {
      return "unknown";
    }
  }

  /**
   * Every 2 s: tails of meetings no longer recording (or not allowed, or the switch off) dropped; a recording meeting
   * gets one before its first frame (PR #293 r2 P3: the worker warms up as soon as a meeting records); none: no worker.
   */
  private liveHousekeep(): void {
    for (const id of [...this.liveTails.keys()]) if (this.liveState(id) === "off") this.liveDiscard(id, true);
    for (const m of this.working())
      if (
        m.status === "recording" &&
        !this.liveOff.has(m.conversationId) &&
        this.liveShowable(m.conversationId)
      )
        this.liveTail(m.conversationId);
    this.liveSettle();
  }

  /**
   * The provisional tick (P2, Q2): never queued and never replayed. The usual passes and the slot's next step come
   * first (`wake`: confirmed work picked by `nextJob` starts there); a tick that then finds the slot taken does nothing
   * more. Otherwise, for a recording meeting whose live sound came, past its backoff, unless its next piece is due
   * within `LIVE.protectMs`: the worker started (its warm-up — the same priority, its own deadline) when there is none,
   * else one call when one is due (`LiveTail.plan`). The slot is taken synchronously.
   */
  liveTick(): void {
    if (!this.started || this.closed || this.bootPending()) return;
    try {
      this.liveHousekeep();
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.step_failed", { err: e });
      return;
    }
    if (!this.o.liveWorker || !this.liveNeeded()) return;
    this.wake();
    if (this.slot || this.closed) return;
    // Only a tick that saw there is no confirmed work takes the slot (PR #293 r3): a reading that fails is not "none".
    try {
      if (this.nextJob()) return;
    } catch {
      return;
    }
    const t = this.now();
    for (const [meetingId, tail] of this.liveTails) {
      if (t < tail.retryAt) continue;
      const due = tail.dueInMs(t, this.limits.pieceSeconds * 1000) ?? this.liveDueBeforeSound(meetingId, t);
      // Its due time unreadable (PR #293 r8): not "not protected" — this tick leaves it, the next one reads again.
      if (due === null) continue;
      // Within `protectMs` (that very moment too — PR #293 r4): left to the confirmed piece.
      if (due !== undefined && due <= LIVE.protectMs) continue;
      if (this.liveState(meetingId) !== "on") continue;
      if (this.liveWorker && !this.liveWorker.alive()) {
        // Gone between calls (its memory limit, a crash): a failure; stopped (its exit seen, its folder removed) first.
        void this.liveStopWorker();
        return this.liveFailed(meetingId, "live_exit");
      }
      if (!this.liveWorker) {
        // No new worker while this server's last one is not seen gone yet — the confirmed work goes on meanwhile.
        if (this.liveStopping) return;
        return this.liveClaim({ meetingId, kind: "start", dropped: false }, (run) => this.liveStart(run));
      }
      const plan = tail.plan();
      if (!plan) continue;
      return this.liveClaim({ meetingId, kind: "call", dropped: false }, (run) =>
        this.liveCall(run, tail, plan),
      );
    }
  }

  /**
   * Before a meeting's first live frame (PR #293 r3 P3): when its next piece is due, from the last piece received (its
   * upload follows the recorder's restart) or else the meeting's start — the recorder restarts every `pieceSeconds`.
   * `null`: it could not be read (PR #293 r8) — the caller leaves this tick.
   */
  private liveDueBeforeSound(meetingId: string, now: number): number | undefined | null {
    try {
      const m = this.get(meetingId);
      if (!m) return undefined;
      const last = this.o.db
        .select({ t: sql<number | null>`max(${meetingPieces.receivedAt})` })
        .from(meetingPieces)
        .where(eq(meetingPieces.meetingId, meetingId))
        .get()?.t;
      const pieceMs = this.limits.pieceSeconds * 1000;
      const since = Math.max(0, now - (last ?? m.startedAt));
      const rem = since % pieceMs;
      // At a piece's very due time (a whole period or more after): due now — protected (PR #293 r7 P3).
      return since > 0 && rem === 0 ? 0 : pieceMs - rem;
    } catch {
      return null;
    }
  }

  /**
   * The slot taken for a provisional step (synchronously); released when it ended — a cancelled one once its stop
   * answered — then the confirmed work's turn.
   */
  private liveClaim(run: LiveRun, step: (run: LiveRun) => Promise<void>): void {
    let done!: () => void;
    this.slot = new Promise<void>((r) => (done = r));
    this.liveRun = run;
    this.liveYieldAt = undefined;
    void (async () => {
      try {
        await step(run);
        if (run.dropped) await this.liveStopped;
      } catch (e) {
        logEvent(this.o.log, "warn", "meeting.live_failed", { conversationId: run.meetingId, err: e });
      } finally {
        this.liveRun = undefined;
        this.slot = undefined;
        try {
          this.liveSettle();
          if (this.started && !this.closed) {
            this.passes();
            this.pump();
          }
        } finally {
          done();
        }
      }
    })();
  }

  /**
   * A failure of the worker for this meeting (Q2, PR #293 r1): counted on its tail (gone with its lines), its next try
   * — a start or a call to a worker still running — after the backoff; too many in a row: its lines off.
   */
  private liveFailed(meetingId: string, code: (typeof MEETING_LIVE_LOG_CODES)[number]): void {
    const tail = this.liveTails.get(meetingId);
    if (!tail) return;
    tail.failures++;
    tail.retryAt = this.now() + LIVE.backoffMs(tail.failures);
    logEvent(this.o.log, "warn", "meeting.live_failed", {
      conversationId: meetingId,
      meetingCode: code,
      count: tail.failures,
    });
    if (tail.failures >= LIVE.maxFailures) {
      this.liveOff.add(meetingId);
      this.liveDiscard(meetingId, true);
      void this.liveStopWorker();
      logEvent(this.o.log, "warn", "meeting.live_off", { conversationId: meetingId });
    }
  }

  /** The worker's folder of one generation: `in/` (tails, its warm-up WAV) and `py/` (its HOME and TMPDIR). */
  private liveFolder(gen: number): { dir: string; warm: string } {
    const root = storagePaths(this.o.dataDir).meetingScratch;
    fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 });
    if (!plainFolder(root)) throw new Error("meeting scratch is not a plain folder");
    const dir = path.join(root, `live-${gen}-${crypto.randomUUID()}`);
    fs.mkdirSync(dir, { mode: 0o700 });
    const real = fs.realpathSync.native(dir);
    const f = workFolders(real);
    fs.mkdirSync(f.in, { mode: 0o700 });
    fs.mkdirSync(path.join(f.py, "tmp"), { recursive: true, mode: 0o700 });
    // Two seconds of a quiet tone: the warm-up decode (its words never read).
    const pcm = Buffer.alloc(2 * MEETING_LIVE.rate * 2);
    for (let i = 0; i < pcm.length / 2; i++)
      pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / MEETING_LIVE.rate) * 2000), i * 2);
    const warm = path.join(f.in, "warm.wav");
    fs.writeFileSync(warm, wavOf(pcm), { flag: "wx", mode: 0o600 });
    return { dir: real, warm };
  }

  /**
   * The worker's start (Q2, Q5): a new generation and its folder, the process, its warm-up within `LIVE.readyMs`.
   * Confirmed work that comes meanwhile cancels it at once (`liveYield`: not a failure).
   */
  private async liveStart(run: LiveRun): Promise<void> {
    const ready = this.o.state();
    const make = this.o.liveWorker;
    if (ready.state !== "available" || !make) return;
    const gen = ++this.liveGen;
    let folder: { dir: string; warm: string };
    try {
      folder = this.liveFolder(gen);
    } catch (e) {
      logEvent(this.o.log, "warn", "meeting.live_failed", { conversationId: run.meetingId, err: e });
      return this.liveFailed(run.meetingId, "live_folder");
    }
    this.liveDir = folder.dir;
    const w = make({ env: ready.env, gen, dir: folder.dir, warm: folder.warm });
    this.liveWorker = w;
    const began = this.now();
    let ok: boolean;
    try {
      ok = await w.start();
    } catch {
      ok = false;
    }
    if (ok && !run.dropped && this.liveWorker === w) {
      logEvent(this.o.log, "info", "meeting.live_ready", {
        conversationId: run.meetingId,
        durationMs: this.now() - began,
      });
      return;
    }
    if (this.liveWorker === w) await this.liveStopWorker();
    if (!ok && !run.dropped) this.liveFailed(run.meetingId, "live_start_failed");
  }

  /**
   * One provisional call (P2, P3): the window's WAV into the worker's `in/` (owner-only), its answer within the budget,
   * the WAV removed right after. The answer is shown only when nothing changed meanwhile (Q8: the run not dropped, the
   * same tail and generation, the meeting still recording, the switch on, the owner allowed). Past its budget, gone or
   * broken: the worker is stopped (its exit seen) and started again after the backoff; an error answer keeps it, and
   * the next call waits the backoff too.
   */
  private async liveCall(run: LiveRun, tail: LiveTail, plan: LivePlan): Promise<void> {
    const w = this.liveWorker;
    const dir = this.liveDir;
    if (!w || !dir) return;
    // The window this call holds counts against the live memory until it ends (PR #293 r4).
    this.liveCallBytes = plan.pcm.buffer.byteLength;
    try {
      // A tail's WAV whose removal failed before goes first; one that still will not: the worker is stopped and its
      // whole generation folder taken back once its exit is seen (PR #293 r4).
      for (const left of [...this.liveLeftWavs]) if (removeWav(left)) this.liveLeftWavs.delete(left);
      if (this.liveLeftWavs.size) {
        this.liveLeftWavs.clear();
        if (this.liveWorker === w) await this.liveStopWorker();
        return this.liveFailed(run.meetingId, "live_wav");
      }
      const wav = path.join(workFolders(dir).in, `tail-${++this.liveReq}.wav`);
      const began = this.now();
      // The tail's WAV made (its header, then the window as it is — no other copy) and removed (PR #293 r2): a failure
      // of either is this meeting's (`live_wav`, counted with the backoff) — once per call.
      try {
        const fd = fs.openSync(
          wav,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
          0o600,
        );
        try {
          // Every byte, a short write moving on from where it stopped (PR #293 r5); the call only once all is there.
          writeAll(fd, wavHeader(plan.pcm.length));
          writeAll(fd, plan.pcm);
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        if (!removeWav(wav)) this.liveLeftWavs.add(wav);
        return this.liveFailed(run.meetingId, "live_wav");
      }
      // The WAV removed whatever the call did (PR #293 r8): a request that throws — never expected, its answers are
      // values — is the worker's failure all the same (`live_protocol`: it is stopped, the backoff counted).
      let a: LiveAnswer;
      let clean = false;
      try {
        a = await w.request(wav, tail.language, LIVE.budgetMs);
      } catch {
        a = { ok: false, code: "protocol" };
      } finally {
        clean = removeWav(wav);
        if (!clean) this.liveLeftWavs.add(wav);
      }
      // Cancelled (confirmed work came, its lines discarded, the close): nothing shown, not the worker's failure.
      if (run.dropped || this.closed) return;
      if (a.ok) {
        if (!clean) return this.liveFailed(run.meetingId, "live_wav");
        tail.failures = 0;
        const result =
          this.liveTails.get(run.meetingId) === tail && this.liveShowable(run.meetingId)
            ? tail.apply(plan, a.segments, tail.language)
            : { status: "stale" as const, added: 0 };
        if (result.status === "shown") {
          this.changed(run.meetingId);
          // #300 (A1): an adopted result — the provisional translation compares it with the one before.
          this.liveGuard(() => this.translator?.liveAdopted(run.meetingId));
        }
        // The lines this call really added (PR #293 r5).
        logEvent(this.o.log, "info", "meeting.live_call", {
          conversationId: run.meetingId,
          durationMs: this.now() - began,
          count: result.added,
        });
        return;
      }
      if (a.code !== "error" && this.liveWorker === w) await this.liveStopWorker();
      this.liveFailed(run.meetingId, `live_${a.code}` as const);
    } finally {
      this.liveCallBytes = 0;
    }
  }
}
