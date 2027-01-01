import { z } from "zod";

/**
 * Speech into the chat composer (#477): the page records with the microphone, sends the whole recording in one request
 * (`POST /api/dictation`, a WebM body) and gets its words back in the same answer. Nothing is stored on either side.
 * 🎤 asks once. The talking panel (#655) sends the same recording again after `dictation_busy`, and only after that
 * (`busyMs`, `busyEveryMs`).
 */

export const DICTATION_LIMITS = {
  /** A recording shorter than this is not sent. */
  minMs: 500,
  /** The page ends a recording by itself here. */
  maxSeconds: 120,
  /** The server refuses more decoded sound than this — never cut and answered as if it were all. */
  decodedSeconds: 125,
  /** ffmpeg decodes at most this much (a second past `decodedSeconds`, so a longer one is seen as longer). */
  convertSeconds: 126,
  bodyBytes: 8 * 1024 * 1024,
  /** The server's one deadline, from taking the slot to the words (the body's arrival included). */
  serverMs: 60_000,
  /** The page gives a request up after this (an answer that never comes). */
  requestMs: 70_000,
  /** The page waits this long for a stopped recorder's last data. */
  lastDataMs: 3_000,
  /** In the talking panel (#655): after the first `dictation_busy`, asked again every `busyEveryMs` for this long. */
  busyMs: 10_000,
  busyEveryMs: 1_000,
} as const;

/** Why a recording was not turned into words (`{ error }`, and `dictationCode` in the log, with `dictation_ok`). */
export const DICTATION_CODES = [
  /** The account may not use the transcription skill (`AUDIO_SKILL`) — before, during or right after. */
  "dictation_not_allowed",
  /** Transcription is not installed, no room on the disk, or the server is stopping. */
  "dictation_unavailable",
  /** Another recording is being worked on (one at a time on the server, no queue). */
  "dictation_busy",
  "dictation_too_large",
  /** Not a WebM recording. */
  "dictation_type",
  "dictation_too_long",
  /** The page went away (cancelled, left, the connection lost). */
  "dictation_cancelled",
  "dictation_timeout",
  "dictation_failed",
] as const;
export type DictationCode = (typeof DICTATION_CODES)[number];

/** `GET /api/dictation`: whether this account can use it on this server now (the microphone button is shown). */
export const DictationAccess = z.object({ available: z.boolean() });
export type DictationAccess = z.infer<typeof DictationAccess>;

/** `POST /api/dictation`: the words; "" when no speech was heard. */
export const DictationResult = z.object({ text: z.string() });
export type DictationResult = z.infer<typeof DictationResult>;
