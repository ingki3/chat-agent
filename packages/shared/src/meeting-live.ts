import { z } from "zod";

/**
 * 회의록 모드 실시간 잠정 문장 (#286): the recording tab also sends what it records as 16 kHz mono s16 PCM, about one
 * second at a time (`PUT /api/meetings/:id/live`), so the server can show a provisional line while the confirmed
 * 30-second pieces are still on their way. Nothing of it is stored: it is shown only, and replaced by the confirmed
 * words. The confirmed path (pieces, 회의 종료, the transcript) is unchanged.
 *
 * A frame says where its samples are: the recorder's piece number (`x-live-seq`, the piece being recorded when they
 * were captured) and the first sample's place inside that piece (`x-live-sample`, 0 where the piece began), and its
 * place in the tab's continuous sample stream (`x-live-at`). A frame's samples are `[sample, sample + bytes / 2)` of that
 * piece.
 */
export const MEETING_LIVE = {
  /** Samples per second of a frame (mono, signed 16-bit little-endian). */
  rate: 16_000,
  /** One frame's body at most (two seconds); the sender sends about one second. */
  frameBytesMax: 64_000,
  /** What the sender aims for: one second. */
  frameSamples: 16_000,
} as const;

/** The piece number a live frame belongs to (the recorder's `seq`). */
export const MEETING_LIVE_SEQ_HEADER = "x-live-seq";
/** The first sample's place inside that piece (16 kHz samples from where the piece began). */
export const MEETING_LIVE_SAMPLE_HEADER = "x-live-sample";
/**
 * The first sample's place in the tab's one continuous sample stream (16 kHz samples since its tap began, across every
 * piece): a frame that does not start where the last one ended is a hole the server sees, at a piece's edge too.
 */
export const MEETING_LIVE_AT_HEADER = "x-live-at";
/**
 * `1` on the first frame after the tab noted a piece's start late — after it had already sent samples past it under the
 * piece before: what it sent from that piece's start on is uncertain, and the server starts its tail again there.
 */
export const MEETING_LIVE_RESET_HEADER = "x-live-reset";

/**
 * The live route's own refusals (beside the meeting's codes it shares — `meeting_disabled`, `meeting_not_recording`,
 * `meeting_session_mismatch`, …): a frame that is not one (`meeting_live_frame`), out of order (`meeting_live_order`),
 * too many or too much (`meeting_live_rate`), the server's budget for them full (`meeting_live_busy`), provisional lines
 * turned off for this meeting (`meeting_live_off`, after repeated failures — the recording goes on), a piece further
 * than the server's received pieces allow yet (`meeting_live_ahead`: their uploads are late — this frame only, the tab
 * goes on sending).
 */
export const MEETING_LIVE_CODES = [
  "meeting_live_frame",
  "meeting_live_order",
  "meeting_live_rate",
  "meeting_live_busy",
  "meeting_live_off",
  "meeting_live_ahead",
] as const;
export type MeetingLiveCode = (typeof MEETING_LIVE_CODES)[number];

/** A frame taken: `kept` samples are in the provisional buffer (0: already confirmed, or a repeat); `gap`: a hole before it. */
export const LiveFrameResponse = z.object({
  ok: z.literal(true),
  kept: z.number().int().nonnegative(),
  gap: z.boolean(),
});
export type LiveFrameResponse = z.infer<typeof LiveFrameResponse>;

/** Fixed codes of the provisional worker's failures in the server's log (`meeting.live_failed`) — never a word. */
export const MEETING_LIVE_LOG_CODES = [
  "live_start_failed",
  "live_folder",
  "live_timeout",
  "live_exit",
  "live_protocol",
  "live_error",
  "live_stop_unconfirmed",
  "live_wav",
  "live_reaped",
] as const;
