import type { SetName } from "./meeting-names.js";
import { z } from "zod";
import { ChangeSettingsRequest, Conversation } from "./chat.js";

/**
 * 회의록 모드 (#273): a meeting is a conversation (`kind: "meeting"`) whose browser records the microphone in pieces of
 * about 30 seconds; the server transcribes each piece on this Mac (ffmpeg + MLX Whisper, the app's pinned audio set —
 * never OpenRouter) and labels speakers on the last 3 minutes (Nemotron, provisional numbers). Stage ② receives and
 * processes, ③ shows it live and answers questions, ④ ends it: the final speaker pass over the whole recording, the
 * minutes (a markdown artifact made by a standard run), the sound deleted, a notification.
 */

/** Limits shared by the server and the recorder. */
export const MEETING_LIMITS = {
  /** One piece of recording (the browser restarts its recorder this often). */
  pieceSeconds: 30,
  /** Longest meeting (seconds of recording): the page warns before it and finishes by itself. */
  maxSeconds: 2 * 60 * 60,
  /** The page's warning before the limit. */
  warnBeforeSeconds: 5 * 60,
  /** Bytes one uploaded piece may have (a 30 s Opus piece is well under 1 MB). */
  pieceBytes: 8 * 1024 * 1024,
  /** A piece may decode to at most its nominal length plus this (the browser's timer is not exact). */
  pieceSlackSeconds: 5,
  /** Speaker labels: the window re-labelled after each piece. */
  speakerWindowSeconds: 180,
  /** The silence cut looks for the quietest `cutWindowMs` inside the last `cutLookMs` of a piece. */
  cutLookMs: 3000,
  cutWindowMs: 200,
  /** Characters kept of one segment's text (Whisper's longest are far shorter). */
  segmentChars: 2000,
} as const;

/** The most pieces a meeting may have (its length in pieces, plus a few for a late timer). */
export const MEETING_MAX_PIECES = Math.ceil(MEETING_LIMITS.maxSeconds / MEETING_LIMITS.pieceSeconds) + 4;

/** The recorder's MIME type (desktop Chrome). Other browsers are told so and nothing is made. */
export const MEETING_MIME = "audio/webm;codecs=opus";

/** The header carrying the recorder session the server issued when the meeting was made (only that tab uploads). */
export const MEETING_SESSION_HEADER = "x-meeting-session";
/** Optional: the piece's SHA-256 as the browser computed it (checked against what arrived). */
export const MEETING_SHA_HEADER = "x-piece-sha256";

/**
 * `recording` → (회의 종료) `finishing` until every piece up to the last one is in (or known missing) and transcribed →
 * `finalizing` (stage ④): the final speaker pass over the whole recording (`finalPass` null until it is stored as
 * `final`, or `kept` when it could not run), then the minutes run → `done` (its one markdown artifact) or `failed`
 * (the transcript kept; 회의록 다시 만들기 starts another attempt). `stopped`: ended without that — a restart, a closed
 * tab, an upload that kept failing (확정 사항 4: no recovery; what was transcribed stays; no minutes). `ended` is no
 * longer written: a row an earlier build left `ended` is handled at start as a pass cut short by a restart.
 */
export const MEETING_STATUSES = [
  "recording",
  "finishing",
  "ended",
  "finalizing",
  "done",
  "stopped",
  "failed",
] as const;
export const MeetingStatus = z.enum(MEETING_STATUSES);
export type MeetingStatus = z.infer<typeof MeetingStatus>;
/** Recording is still open (one per user, one on the whole server). */
export const MEETING_OPEN: ReadonlySet<MeetingStatus> = new Set(["recording", "finishing"]);

export const MEETING_PIECE_STATUSES = [
  "received",
  "transcribing",
  "done",
  "failed",
  "missing",
  "discarded",
] as const;
export const MeetingPieceStatus = z.enum(MEETING_PIECE_STATUSES);
export type MeetingPieceStatus = z.infer<typeof MeetingPieceStatus>;

/** Why a meeting or one of its pieces did not go on (fixed codes: the API, the logs). */
export const MEETING_CODES = [
  "meeting_disabled",
  "meeting_not_allowed",
  "meeting_unavailable",
  "meeting_open",
  "meeting_busy",
  /** #724: a conversation that cannot take a meeting now — it has one, its kind, a reply being written, a family share. */
  "meeting_here_already",
  "meeting_not_here",
  "meeting_reply_running",
  "meeting_shared_here",
  /** #724: translation asked for, and the conversation's connection choice is not the one the page showed. */
  "meeting_connection_changed",
  "meeting_disk_full",
  /** A piece could not be written to the disk (a write or its fsync failed). */
  "meeting_storage_failed",
  "meeting_not_found",
  "meeting_not_recording",
  "meeting_session_mismatch",
  "meeting_piece_out_of_range",
  "meeting_piece_conflict",
  "meeting_piece_closed",
  "meeting_piece_too_large",
  "meeting_piece_empty",
  "meeting_piece_type",
  "meeting_piece_hash",
  "meeting_finish_conflict",
  /** A piece ffmpeg could not read, one longer than a piece can be, or none of it was sound. */
  "meeting_decode_failed",
  "meeting_piece_too_long",
  /** The local transcription failed (no outside fallback for meetings). */
  "meeting_stt_failed",
  /** A piece never arrived (finish waited for it, or a later one came long ago). */
  "meeting_piece_missing",
  /** Why a meeting was stopped. */
  "meeting_interrupted",
  "meeting_idle",
  "meeting_upload_failed",
  "meeting_mic_lost",
  "meeting_stopped_by_user",
  "meeting_switched_off",
  "meeting_too_long",
  /** A meeting conversation (and anything in it but its finished minutes) is its owner's only (확정 사항 7). */
  "meeting_private",
  /** `meeting_transcript` (#273 stage ③): not this run's meeting to read (owner, kind, switch, a scheduled run). */
  "meeting_not_available",
  /** `meeting_transcript`: an input that parses but means nothing (a reversed range, an unknown cursor, blank words). */
  "meeting_bad_input",
  /** Stage ④: the final speaker pass could not run or failed (the speakers stay provisional — `kept`). */
  "meeting_final_failed",
  /** The minutes run failed, was stopped, could not start or is gone. */
  "meeting_minutes_failed",
  /** The minutes run ended without exactly one markdown artifact of its own. */
  "meeting_minutes_missing",
  /** 회의록 다시 만들기 for a meeting whose minutes are done, or that was stopped or is still recording. */
  "meeting_minutes_conflict",
  /** #660: a speaker's name while the numbers may still change, for a transcript since changed, or not a name. */
  "meeting_names_closed",
  "meeting_names_stale",
  "meeting_name_invalid",
  /**
   * 실시간 번역 (#287): why translation cannot be turned on — the meeting's runtime is not Claude, Haiku 5.5 is not
   * allowed for this user on that connection, there is no usable Claude connection — or (`…_unavailable`) any of them
   * when a request asked for it.
   */
  "meeting_translation_runtime",
  "meeting_translation_model",
  "meeting_translation_connection",
  "meeting_translation_unavailable",
  /** A translation batch failed (the runtime, its answer) — retried a few times, then the lines say 번역 실패. */
  "meeting_translation_failed",
  /** Claude Haiku 5.5 is at its usage limit on the meeting's connection: nothing is sent until it passes. */
  "meeting_translation_limited",
] as const;
export type MeetingCode = (typeof MEETING_CODES)[number];

/** `POST /api/meetings/:id/stop`: why the page stopped (the reasons a page may give). */
export const STOP_REASONS = ["upload_failed", "mic_lost", "user"] as const;
export const StopMeetingRequest = z.object({ reason: z.enum(STOP_REASONS).default("user") }).strict();

// ---- 실시간 번역 (#287) ----

/** The meeting's source language (fixed at the start): Whisper's `language`, or `auto` (detected per unit). */
export const MEETING_SOURCE_LANGS = ["ko", "en", "ja", "zh", "auto"] as const;
export const MeetingSourceLang = z.enum(MEETING_SOURCE_LANGS);
export type MeetingSourceLang = z.infer<typeof MeetingSourceLang>;
/** Where it is held (#465; fixed at the start): in a `loud_room` voices buried in a steady noise are transcribed too. */
export const MEETING_PLACES = ["usual", "loud_room"] as const;
export const MeetingPlace = z.enum(MEETING_PLACES);
export type MeetingPlace = z.infer<typeof MeetingPlace>;
/** The places' names on screen, and what each does. */
export const MEETING_PLACE_TEXT: Record<MeetingPlace, { label: string; help: string }> = {
  usual: { label: "보통", help: "대부분의 회의에 맞아요. 주변 소리보다 또렷한 목소리를 받아써요." },
  loud_room: {
    label: "에어컨 소리가 큰 방",
    help: "소음에 묻힌 목소리까지 받아써요. 하지 않은 말이 적힐 수 있으니 카페나 식당에서는 쓰지 마세요.",
  },
};
/** What a meeting's confirmed lines may be translated into (null: off — the default). */
export const MEETING_TARGET_LANGS = ["ko", "en", "ja", "zh"] as const;
export const MeetingTargetLang = z.enum(MEETING_TARGET_LANGS);
export type MeetingTargetLang = z.infer<typeof MeetingTargetLang>;
/** The languages' names on screen. */
export const MEETING_LANG_TEXT: Record<MeetingSourceLang, string> = {
  ko: "한국어",
  en: "영어",
  ja: "일본어",
  zh: "중국어",
  auto: "자동 감지",
};
/**
 * The one translation model (확정 사항 1): Claude Haiku 5.5 on the meeting's own Claude connection — never another
 * connection, OpenRouter or a local model.
 */
export const MEETING_TRANSLATION_MODEL = "claude-haiku-5-5";
/** Why translation cannot be turned on (a fixed code), on screen. */
export const MEETING_TRANSLATION_TEXT: Record<string, string> = {
  meeting_translation_runtime: "번역은 Claude 런타임으로 진행하는 회의에서만 쓸 수 있어요.",
  meeting_translation_model: "이 계정은 Claude Haiku 5.5를 쓸 수 없어 번역을 켤 수 없어요.",
  meeting_translation_connection:
    "번역에 쓸 Claude 연결이 없거나 바뀌어 번역할 수 없어요. 다른 연결로 바꿔 보내지 않아요.",
  meeting_translation_unavailable: "지금은 번역을 켤 수 없어요.",
  meeting_translation_limited: "Claude Haiku 5.5 사용 한도에 도달했어요. 한도가 풀리면 다시 번역해요.",
};
/** RC1: shown with a halted meeting's reason — its translation never comes back in it. */
export const MEETING_TRANSLATION_HALTED = "이 회의에서는 다시 켤 수 없어요. 새 회의에서 번역을 켜 주세요.";
/** Why a meeting's translation halted — the halts that are not the translation's own codes (RC1, RD6). */
const MEETING_TRANSLATION_HALT_TEXT: Record<string, string> = {
  meeting_interrupted: "서버가 다시 시작되어 번역이 멈췄어요.",
  meeting_switched_off: "관리자가 회의록 모드를 꺼서 번역이 멈췄어요.",
  meeting_not_allowed: "회의록 권한이 없어져 번역이 멈췄어요.",
};
/** Why a meeting's translation halted, on screen (RC1, RD6): its own code's text, else this. */
export const meetingTranslationHaltText = (code: string): string =>
  MEETING_TRANSLATION_TEXT[code] ?? MEETING_TRANSLATION_HALT_TEXT[code] ?? "번역이 멈췄어요.";
/**
 * The one line shown with the translation choice (확정 사항 1, T3) — #300: what is being said goes too (the provisional
 * sentences two results agreed on).
 */
export const MEETING_TRANSLATION_NOTICE =
  "번역을 켜면 대본과 받아쓰는 중인 문장이 지금 선택된 Claude 연결로 전송돼요. 한 번 보낸 글은 되돌릴 수 없어요.";

/** Whether translation can be turned on (and why not, a fixed code). */
export const MeetingTranslationAccess = z.object({
  available: z.boolean(),
  reason: z.string().nullable(),
});
export type MeetingTranslationAccess = z.infer<typeof MeetingTranslationAccess>;

/**
 * A confirmed line's translation as shown under it (a display field — never in the model's input): its text, or
 * `pending` (번역 중 — still to come in this process) / `failed` (번역 실패 — after its retries). Lines that are not
 * translated (off, the same language as the source, a meeting no longer translated) have none.
 */
export const MeetingLineTranslation = z.union([
  z.object({ lang: MeetingTargetLang, text: z.string() }),
  z.object({ lang: MeetingTargetLang, state: z.enum(["pending", "failed"]) }),
]);
export type MeetingLineTranslation = z.infer<typeof MeetingLineTranslation>;

/** A meeting's translation settings and state (`MeetingView.translation`). */
export const MeetingTranslationView = MeetingTranslationAccess.extend({
  sourceLang: MeetingSourceLang,
  /** The target now (null: off) — a change applies from the next line on. */
  targetLang: MeetingTargetLang.nullable(),
  /** Lines are still being translated in this process (the live stream stays open for them after the end). */
  active: z.boolean(),
  /** Why its translation is halted (a fixed code), or null — for good in this meeting (RC1). */
  halted: z.string().nullable().optional(),
});
export type MeetingTranslationView = z.infer<typeof MeetingTranslationView>;

/** `GET /api/meetings?…` (#287): the new-conversation chip's current choice (all optional) for `translation`. */
export const MeetingTranslationAccessQuery = z
  .object({
    runtime: z.enum(["claude-code", "codex"]).optional(),
    model: z.string().min(1).max(100).optional(),
    effort: z.string().min(1).max(20).optional(),
    useShared: z.enum(["0", "1", "true", "false"]).optional(),
  })
  .strict();

/** `PUT /api/meetings/:id/translation`: the target from the next line on (null: off). Recording or finishing only. */
export const SetMeetingTranslationRequest = z.object({ targetLang: MeetingTargetLang.nullable() }).strict();

/** `GET /api/meetings`: whether this user may start one now, and the recorder's settings. */
export const MeetingsState = z.object({
  /** The admin's 회의록 모드 switch is on and the local transcription is installed and allowed for this user. */
  enabled: z.boolean(),
  /** Why not (a fixed code), when not. */
  reason: z.string().nullable(),
  pieceSeconds: z.number().int().positive(),
  maxSeconds: z.number().int().positive(),
  /** This user's meeting still recording, if any. */
  open: z.object({ conversationId: z.string() }).nullable(),
  /** 실시간 번역 (#287): whether a Claude meeting of this user could be translated (Haiku 5.5 on its connection). */
  translation: MeetingTranslationAccess.optional(),
});
export type MeetingsState = z.infer<typeof MeetingsState>;

/** The final speaker pass (stage ④): `final` — over the whole recording; `kept` — it could not run (provisional). */
export const MeetingFinalPass = z.enum(["final", "kept"]);
export type MeetingFinalPass = z.infer<typeof MeetingFinalPass>;

export const MeetingView = z.object({
  conversationId: z.string(),
  status: MeetingStatus,
  startedAt: z.number(),
  /** When its last step was done (`ended`), or when it was stopped. */
  endedAt: z.number().nullable(),
  /** Once the recording is closed: its start plus what was recorded (`recordedSeconds`) — the length shown. */
  recordingEndedAt: z.number().nullable().optional(),
  /** Seconds of recording received and decoded so far. */
  recordedSeconds: z.number(),
  /**
   * `recordedSeconds` is the recording's final length: it is closed (회의 종료 accepted or stopped), and every piece up
   * to the last has arrived and been decoded (or is missing) — steps such as speakers may still remain (review r8).
   */
  lengthFinal: z.boolean().optional(),
  /** The last piece, once 회의 종료 said it. */
  expectedLastSeq: z.number().int().nullable(),
  pieces: z.object({
    received: z.number().int(),
    done: z.number().int(),
    failed: z.number().int(),
    missing: z.number().int(),
    /** Steps left to run (words, speakers, tails). */
    pending: z.number().int(),
    /** Pieces still to arrive (a hole, or after 회의 종료 the ones up to the last) — not counted in `pending`. */
    waiting: z.number().int().optional(),
  }),
  /** The meeting is transcribed without a hole up to here (milliseconds from its start) — "N분 N초까지 받아씀". */
  transcribedUntilMs: z.number().int(),
  /** Goes up with every change of the transcript (`GET …/transcript?since=`). */
  version: z.number().int(),
  errorCode: z.string().nullable(),
  /** Stage ④: the final speaker pass — null until it ran (or while the meeting records). */
  finalPass: MeetingFinalPass.nullable().optional(),
  /**
   * Stage ④: the minutes — the run of the current attempt (null until it starts), its artifact once `done`, and the
   * attempt (0, then +1 for every 회의록 다시 만들기 — sent back with it).
   */
  minutes: z
    .object({ runId: z.string().nullable(), artifactId: z.string().nullable(), attempt: z.number().int() })
    .optional(),
  /** 실시간 번역 (#287): the languages, whether it can be turned on now, whether lines are still translated. */
  translation: MeetingTranslationView.optional(),
  /** #660: the names to show (`SetName`) — decided by the server alone. */
  names: z
    .array(z.object({ speaker: z.number().int(), name: z.string(), foundMs: z.number().int().optional() }))
    .optional(),
});
export type MeetingView = z.infer<typeof MeetingView>;

export const MeetingSegment = z.object({
  startMs: z.number().int(),
  endMs: z.number().int(),
  text: z.string(),
  /** Provisional speaker number (0-based; shown as 화자 n+1), null while not known. */
  speaker: z.number().int().nullable(),
  /** 실시간 번역 (#287): shown under the line (the page's only — never the tool's, the note's or the minutes'). */
  translation: MeetingLineTranslation.optional(),
});
export type MeetingSegment = z.infer<typeof MeetingSegment>;

export const MeetingTranscriptPiece = z.object({
  seq: z.number().int(),
  status: MeetingPieceStatus,
  errorCode: z.string().nullable(),
  segments: z.array(MeetingSegment),
});
export type MeetingTranscriptPiece = z.infer<typeof MeetingTranscriptPiece>;

/** `GET /api/meetings/:id/transcript?since=<version>`: the pieces changed after that version (all without it). */
export const MeetingTranscript = z.object({
  version: z.number().int(),
  /**
   * The newest words, not stored yet (held back so a secret said across a cut is masked whole — at most 64
   * characters, masked at this read), with the segment each belongs to. Not versioned: shown after that segment's
   * stored words.
   */
  liveTail: z
    .array(z.object({ seq: z.number().int(), index: z.number().int(), text: z.string() }))
    .optional(),
  pieces: z.array(MeetingTranscriptPiece),
});
export type MeetingTranscript = z.infer<typeof MeetingTranscript>;

/** `POST /api/meetings` (#287: the source language, fixed; the translation target, off unless chosen). */
export const CreateMeetingRequest = z
  .object({
    settings: ChangeSettingsRequest.optional(),
    sourceLang: MeetingSourceLang.optional(),
    targetLang: MeetingTargetLang.nullable().optional(),
    /** #465: left out — `usual`. */
    place: MeetingPlace.optional(),
  })
  .strict();
export const CreateMeetingResponse = z.object({
  conversation: Conversation,
  meeting: MeetingView,
  /** The recorder session: sent with every piece and with 회의 종료. Only this tab has it. */
  recorderSession: z.string(),
});
export type CreateMeetingResponse = z.infer<typeof CreateMeetingResponse>;

export const UploadPieceResponse = z.object({
  seq: z.number().int(),
  sha256: z.string(),
  /** The same piece had arrived already (a retry). */
  duplicate: z.boolean(),
});

export const FinishMeetingRequest = z
  .object({ lastSeq: z.number().int().min(0).max(MEETING_MAX_PIECES) })
  .strict();

/**
 * `GET`/`PUT /api/admin/meetings`: the 회의록 모드 switch — off unless the admin turns it on (its default in code stays
 * off, as 영상 합성's).
 */
export const MeetingAdmin = z.object({ enabled: z.boolean() });
export type MeetingAdmin = z.infer<typeof MeetingAdmin>;
export const SetMeetingAdminRequest = z.object({ enabled: z.boolean() }).strict();

/**
 * `POST /api/conversations/:id/meeting` (#724): the meeting starts in that conversation, on its own settings.
 * `useShared`: 공용으로 쓰기 as the page shows it (null: no settings of its own) — with translation, refused if it is not so.
 */
export const StartMeetingHereRequest = CreateMeetingRequest.omit({ settings: true }).extend({
  useShared: z.boolean().nullable().optional(),
});

/** What the page says for a refusal. */
export const MEETING_ERRORS: Record<string, string> = {
  meeting_disabled: "회의록 모드가 꺼져 있어요. 관리자에게 문의하세요.",
  meeting_not_allowed: "이 계정은 음성 받아쓰기를 쓸 수 없어요. 관리자에게 문의하세요.",
  meeting_unavailable: "이 서버에서는 지금 받아쓰기를 할 수 없어요.",
  meeting_open: "이미 녹음 중인 회의가 있어요.",
  meeting_busy: "다른 회의가 녹음 중이에요. 끝난 뒤에 시작하세요.",
  meeting_here_already:
    "대화 하나에 회의는 한 번이에요. 새 대화에서 시작해 주세요. 이 대화의 회의록과 대본은 그대로 남아요.",
  meeting_not_here: "예약 대화나 가져온 대화에서는 회의를 시작할 수 없어요. 새 대화에서 시작해 주세요.",
  meeting_reply_running: "답을 쓰는 중이에요. 답이 끝난 뒤에 시작해 주세요.",
  meeting_shared_here:
    "이 대화나 안의 문서를 가족에게 공유하고 있어 여기서는 회의를 시작할 수 없어요. 공유를 끄거나 새 대화에서 시작해 주세요.",
  meeting_connection_changed:
    "이 대화의 연결 설정이 바뀌었어요. 회의 시작 창을 닫고 확인한 뒤 다시 열어 주세요.",
  meeting_card:
    "회의가 시작되기 전의 글은 고치거나 다시 만들 수 없어요. 회의 카드가 함께 지워지기 때문이에요.",
  meeting_disk_full: "서버의 저장 공간이 부족해요.",
  meeting_storage_failed: "녹음 조각을 서버에 저장하지 못했어요.",
  meeting_not_found: "회의를 찾을 수 없어요.",
  meeting_not_recording: "이 회의는 이미 녹음이 끝났어요.",
  meeting_session_mismatch: "이 창에서 시작한 녹음이 아니에요.",
  meeting_piece_out_of_range: "회의를 마친 뒤의 녹음 조각이에요.",
  meeting_piece_conflict: "같은 번호의 다른 녹음 조각이 이미 있어요.",
  meeting_piece_closed: "이 녹음 조각은 더 받지 않아요.",
  meeting_piece_too_large: "녹음 조각이 너무 커요.",
  meeting_piece_empty: "녹음 조각이 비어 있어요.",
  meeting_piece_type: "이 브라우저의 녹음 형식은 받을 수 없어요.",
  meeting_piece_hash: "녹음 조각이 전송 중에 바뀌었어요.",
  meeting_finish_conflict: "회의 종료 요청이 맞지 않아요. 화면을 새로 고쳐 보세요.",
  meeting_too_long: "회의가 2시간을 넘었어요.",
  meeting_private: "회의 대화는 본인만 볼 수 있어요. 완성된 회의록만 공유할 수 있어요.",
  meeting_minutes_conflict: "지금은 회의록을 다시 만들 수 없어요. 화면을 새로 고쳐 보세요.",
  meeting_names_closed: "회의록을 다시 만드는 중이라 저장하지 못했어요.",
  meeting_names_stale: "그사이 대본이 바뀌었어요. 누가 한 말인지 다시 보고 저장해 주세요.",
  meeting_name_invalid: "이름은 30자까지, 글자와 숫자, 띄어쓰기, . - ' · 만 쓸 수 있어요.",
  ...MEETING_TRANSLATION_TEXT,
};

/** What a piece's or a meeting's code means on screen. */
export const MEETING_CODE_TEXT: Record<string, string> = {
  meeting_decode_failed: "이 구간의 소리를 읽지 못했어요",
  meeting_piece_too_long: "이 구간의 녹음이 너무 길어요",
  meeting_stt_failed: "이 구간은 받아쓰지 못했어요",
  meeting_piece_missing: "이 구간의 녹음이 도착하지 않았어요",
  meeting_interrupted: "서버가 다시 시작되어 녹음이 멈췄어요. 받아쓴 내용은 남아 있어요.",
  meeting_idle: "녹음 조각이 한동안 오지 않아 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.",
  meeting_upload_failed: "녹음 조각을 계속 보내지 못해 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.",
  meeting_mic_lost: "마이크 연결이 끊겨 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.",
  meeting_stopped_by_user: "녹음을 중단했어요. 받아쓴 내용은 남아 있어요.",
  meeting_switched_off: "관리자가 회의록 모드를 꺼서 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.",
  meeting_too_long: "회의가 2시간을 넘어 멈췄어요. 받아쓴 내용은 남아 있어요.",
  meeting_not_allowed: "이 계정의 음성 받아쓰기 권한이 꺼져 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.",
};

/**
 * Why the minutes were not made (a `failed` meeting, stage ④): the page's words — fixed texts only. The transcript is
 * kept in every case; 회의록 다시 만들기 starts another attempt.
 */
export const MEETING_FAILED_TEXT: Record<string, string> = {
  meeting_minutes_failed: "회의록을 만들지 못했어요. 받아쓴 내용은 남아 있어요.",
  meeting_minutes_missing: "회의록 문서를 하나로 확인하지 못했어요. 받아쓴 내용은 남아 있어요.",
  meeting_interrupted:
    "정리하는 동안 서버가 다시 시작되어 회의록을 만들지 못했어요. 받아쓴 내용은 남아 있어요.",
  meeting_switched_off: "관리자가 회의록 모드를 꺼서 회의록을 만들지 못했어요. 받아쓴 내용은 남아 있어요.",
};
/** The same reasons, short (the notification's "회의록을 만들지 못했어요 — <이유>"). */
export const MEETING_FAILED_SHORT: Record<string, string> = {
  meeting_minutes_failed: "작성 실패",
  meeting_minutes_missing: "회의록 문서 확인 실패",
  meeting_interrupted: "서버 재시작",
  meeting_switched_off: "회의록 모드 꺼짐",
};

/**
 * The minutes request (stage ④, lock L4): the user message the server writes when it starts the minutes run — the
 * only stored words of that turn (the transcript is read with `meeting_transcript`). Shown as a user bubble.
 */
export const MEETING_MINUTES_PROMPT = "회의가 끝났어요. 회의록을 작성해 주세요.";

/** `POST /api/meetings/:id/minutes` (회의록 다시 만들기): the failed attempt the page saw (review R10). */
export const RetryMinutesRequest = z.object({ attempt: z.number().int().min(0) }).strict();

/**
 * `PUT /api/meetings/:id/names` (#660): one speaker's name — empty: none. Its letters and length, once tidied:
 * `meetingNameOf`. `version`: of the transcript the page shows — the number is that transcript's.
 */
export const SetMeetingNameRequest = z
  .object({ speaker: z.number().int().min(0), name: z.string(), version: z.number().int() })
  .strict();

/** The one line shown before recording (확정 사항 6). */
export const MEETING_PRIVACY_NOTICE = "음성은 이 Mac에서만 받아쓰고, 받아쓴 글은 선택한 런타임에 전달돼요";

// ---- stage ③: the live panel and questions (#273) ----

/**
 * Nothing more will change (the live stream ends with it): stopped, failed, done — and `ended`, which only an earlier
 * build wrote. `finalizing` stays followed (the final speakers and the minutes come in it); a failed meeting whose
 * minutes are made again is followed again.
 */
export const MEETING_CLOSED: ReadonlySet<MeetingStatus> = new Set(["ended", "stopped", "failed", "done"]);

/**
 * `GET /api/meetings/:id/events`: every `meeting` event is the whole state at one moment — the transcript as `GET
 * …/transcript` (no `since`) gives it and the view as `GET /api/meetings/:id` — never a delta (review R1). The page
 * replaces what it shows with it. Control events: `end` (the meeting is over: the page closes the stream and does
 * not come back) and `evicted` (more than `MEETING_STREAMS_PER_MEETING` pages follow this meeting: the oldest is
 * closed and does not reconnect by itself).
 *
 * `provisional` (#286 stage 2, the stream only — never in `GET`, `?since=` or what the model reads): what was just
 * said, not confirmed yet, shown dimmed after the confirmed transcript (RT3: no meeting time); null when there is
 * none. Never translated. `text` (replan 3, RT8) is the one string the page draws, exactly as it is (`white-space:
 * pre-wrap` — nothing folded, nothing joined on the page): the lines joined by `MEETING_PROVISIONAL_JOIN`, masked by
 * the server in that very form and after the held words (Q6).
 */
export const MeetingProvisional = z.object({
  text: z.string(),
  /**
   * The lines are off for this meeting (`meeting_live_off` — the worker failed too often in a row, PR #293 r10): none
   * come any more; the recording and its transcription go on.
   */
  off: z.boolean().optional(),
  /**
   * #300 (A4): its provisional translation — complete sentences of it two results in a row agreed on, translated on the
   * meeting's own approval (display only: never stored, never in `GET`, what the model reads or the minutes), masked
   * with it in the order shown (right after `text`). Drawn as it is (`pre-wrap`), dimmed, as '(잠정)'.
   */
  translation: z.string().optional(),
});
export type MeetingProvisional = z.infer<typeof MeetingProvisional>;
/** How the server joins the provisional lines into the one text it masks and the page draws (replan 3, RT8). */
export const MEETING_PROVISIONAL_JOIN = " ";
export const meetingProvisionalText = (lines: readonly string[]): string =>
  lines.join(MEETING_PROVISIONAL_JOIN);
/** The panel's words while the provisional lines are off (`MeetingProvisional.off`). */
export const MEETING_PROVISIONAL_OFF_TEXT = "실시간 표시가 멈췄어요. 녹음과 받아쓰기는 계속돼요.";
export const MeetingStreamEvent = z.object({
  view: MeetingView,
  transcript: MeetingTranscript,
  provisional: MeetingProvisional.nullable().optional(),
});
export type MeetingStreamEvent = z.infer<typeof MeetingStreamEvent>;
export const MEETING_STREAMS_PER_MEETING = 4;

/** `[mm:ss]`'s inside (`h:mm:ss` from one hour on) of milliseconds from the meeting's start — the page and the tool. */
export function meetingStamp(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/**
 * One line of a meeting's transcript (review R8, L2): a segment (`seq`, its index in the piece, its real start), or a
 * piece without words (`missing`/`failed`: no time — none is guessed, a piece is not always 30 s), or a done piece
 * whose last stretch failed (`tail`: after its words). `id` is `seq.index` (the tool's cursor).
 */
export type MeetingLine =
  | {
      kind: "speech";
      id: string;
      seq: number;
      index: number;
      startMs: number;
      speaker: number | null;
      /** #660: that number's name, and — found, not written — when the line it is in was said. */
      name?: string | undefined;
      foundMs?: number | undefined;
      text: string;
      /** 실시간 번역 (#287): the page's display field (`meetingLineText` never reads it). */
      translation?: MeetingLineTranslation | undefined;
    }
  | { kind: "gap" | "tail"; id: string; seq: number; index: number; code: string | null };

/**
 * The transcript's lines in order (seq, then segment index) — the one place they are made, for the page, the tool
 * and the turn's note. A segment's held words (`liveTail`) follow its stored ones; a segment with no words yet is
 * left out.
 */
export function meetingLines(
  t: Pick<MeetingTranscript, "pieces" | "liveTail">,
  /** #660: the names to show (`MeetingView.names`), only put on here. */
  set: readonly SetName[] = [],
): MeetingLine[] {
  const live = new Map((t.liveTail ?? []).map((l) => [`${l.seq}.${l.index}`, l.text]));
  const names = new Map(set.map((n) => [n.speaker, n]));
  return t.pieces.flatMap((p): MeetingLine[] => {
    if (p.status === "failed" || p.status === "missing")
      return [{ kind: "gap", id: `${p.seq}.0`, seq: p.seq, index: 0, code: p.errorCode }];
    if (p.status !== "done") return [];
    const out: MeetingLine[] = p.segments.flatMap((s, index): MeetingLine[] => {
      const id = `${p.seq}.${index}`;
      const text = s.text + (live.get(id) ?? "");
      const named = s.speaker === null ? undefined : names.get(s.speaker);
      return text
        ? [
            {
              kind: "speech",
              id,
              seq: p.seq,
              index,
              startMs: s.startMs,
              speaker: s.speaker,
              ...(named?.name ? { name: named.name, foundMs: named.foundMs } : {}),
              text,
              ...(s.translation ? { translation: s.translation } : {}),
            },
          ]
        : [];
    });
    if (p.errorCode)
      out.push({
        kind: "tail",
        id: `${p.seq}.${p.segments.length}`,
        seq: p.seq,
        index: p.segments.length,
        code: p.errorCode,
      });
    return out;
  });
}

/** What a line without words says (the page's words for the code, or a fixed one). */
export const meetingGapText = (code: string | null): string =>
  MEETING_CODE_TEXT[code ?? ""] ?? "이 구간은 받아쓰지 못했어요";

/** `화자 n` (stored 0-based, shown from 1), or nothing while unknown. */
export const meetingSpeaker = (speaker: number | null): string | null =>
  speaker === null ? null : `화자 ${speaker + 1}`;

/** A line as the model reads it: `[mm:ss] 화자 n: 글` (named, #660: `화자 n(이름)`, found: `화자 n(이름, 추정)`; no speaker: `[mm:ss] 글`), a gap `[--:--] (…)`. */
export function meetingLineText(l: MeetingLine): string {
  if (l.kind === "speech") {
    const who = meetingSpeaker(l.speaker);
    return `[${meetingStamp(l.startMs)}] ${who ? `${who}${l.name ? `(${l.name}${l.foundMs === undefined ? "" : ", 추정"})` : ""}: ` : ""}${l.text}`;
  }
  const what = l.kind === "gap" ? "받아쓰기 없음" : "끝부분 받아쓰기 없음";
  return `[--:--] (조각 ${l.seq} ${what}: ${meetingGapText(l.code)})`;
}
