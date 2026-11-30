import type { MeetingView } from "@agentlee/shared";
import { ApiError } from "../api.js";

export const MEETING_POLL_MS = 3000;

/**
 * How often the meeting panel asks again (#273): every few seconds while the meeting has work left or this tab
 * records; not again once it is over. A refusal for good (403 — the switch off, not this account's; 404 — gone)
 * stops asking; a passing failure (the network, a restart) is asked again (review r2).
 */
export function meetingPollMs(
  q: { status: "pending" | "error" | "success"; data: MeetingView | undefined; error: unknown },
  recordingHere: boolean,
): number | false {
  if (
    q.status === "error" &&
    q.error instanceof ApiError &&
    (q.error.status === 403 || q.error.status === 404)
  )
    return false;
  const v = q.data;
  return !v || v.status === "recording" || v.status === "finishing" || v.pieces.pending > 0 || recordingHere
    ? MEETING_POLL_MS
    : false;
}
