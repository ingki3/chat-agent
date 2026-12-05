import { z } from "zod";

/**
 * Notifications (#34, PRD FR-13): the in-app inbox (🔔), web push devices and quiet hours.
 * The server composes every title and body itself (see apps/server/src/notifications/compose.ts); the client
 * only ever shows what it gets.
 */

/** What a notification is about. Admin kinds go to admins only (re-checked right before sending). */
export const NotificationKind = z.enum([
  "schedule_succeeded",
  "schedule_failed",
  /** A schedule's runtime connection is lost or not usable: said before its next run (#56, FR-11.8). */
  "schedule_warning",
  "share_received",
  "connection_lost",
  "system_warning",
  "daily_cost",
  "test",
  /** 기억 정리 (#146, spec §8): proposals wait for the user's review — the count only. */
  "memory_proposal",
  /** 기억 정리 applied changes on its own (자동 반영) — the count only. */
  "memory_applied",
  /** 기억 정리 (#188): the day's last attempt of the user's own round failed — a fixed reason, no content. */
  "memory_failed",
  /**
   * Admin only (#188): the server-wide 기억 정리 setup is broken — an allowed shared connection was deleted or
   * disconnected and users who chose it are paused. How many, no names, no content.
   */
  "dreaming_failed",
  /** 깊이 조사 (#211) finished with a report — its title line only, never the report's content. */
  "research_done",
  /** 깊이 조사 failed, was stopped or reached the cap without anything verified — a fixed reason, no content. */
  "research_failed",
  /** 영상 생성 (#238 stage 3): the video is ready — a fixed line, never the prompt. */
  "video_done",
  /** 영상 생성 failed, timed out or was not confirmed — a fixed reason, never the prompt. */
  "video_failed",
  /** 멀티미디어 합성 (#238 stage 4): the composed video is ready — a fixed line, never the timeline's texts. */
  "compose_done",
  /** 멀티미디어 합성 failed, timed out or was interrupted — a fixed reason only. */
  "compose_failed",
  /** 회의록 모드 (#273 stage ④): the minutes are ready — a fixed line, never a word of the meeting. */
  "meeting_done",
  /** 회의록 모드: the minutes could not be made — a fixed reason only. */
  "meeting_failed",
]);
export type NotificationKind = z.infer<typeof NotificationKind>;

export const Notification = z.object({
  id: z.string(),
  kind: NotificationKind,
  title: z.string(),
  body: z.string(),
  /** In-app path to open (same origin), e.g. `/c/<id>`. */
  url: z.string(),
  createdAt: z.number().int(),
  readAt: z.number().int().nullable(),
});
export type Notification = z.infer<typeof Notification>;

export const NotificationList = z.object({ items: z.array(Notification), unread: z.number().int() });
export type NotificationList = z.infer<typeof NotificationList>;
export const UnreadCount = z.object({ unread: z.number().int() });

/** "HH:MM", 24-hour clock. */
export const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);

/** Quiet hours (방해 금지): both set, or both null (off). Start and end may wrap midnight (23:00 ~ 07:00). */
export const NotificationPrefs = z
  .object({
    quietStart: ClockTime.nullable(),
    quietEnd: ClockTime.nullable(),
    /** IANA time zone the clock times are in. */
    timeZone: z.string().min(1).max(64),
    /** 기억 정리 notifications (#146, spec §8): "기억 제안 대기", "기억 자동 반영", "기억 정리 실패" — on unless off. */
    memoryProposals: z.boolean().optional(),
    memoryApplied: z.boolean().optional(),
    memoryFailed: z.boolean().optional(),
    /** 깊이 조사 notifications (#211): "완료" and "실패·중지" — on unless off. */
    researchDone: z.boolean().optional(),
    researchFailed: z.boolean().optional(),
    /** 영상 생성 notifications (#238 stage 3): "완성" and "실패" — on unless off. */
    videoDone: z.boolean().optional(),
    videoFailed: z.boolean().optional(),
    /** 멀티미디어 합성 notifications (#238 stage 4): "완성" and "실패" — on unless off. */
    composeDone: z.boolean().optional(),
    composeFailed: z.boolean().optional(),
    /** 회의록 모드 notifications (#273 stage ④): "회의록 완성" and "회의록 실패" — on unless off. */
    meetingDone: z.boolean().optional(),
    meetingFailed: z.boolean().optional(),
    /** The settings' revision (+1 on every write, #188 review 9) — in responses; ignored when saving. */
    rev: z.number().int().nonnegative().optional(),
  })
  .refine((p) => (p.quietStart === null) === (p.quietEnd === null), { message: "set both or neither" })
  .refine((p) => p.quietStart === null || p.quietStart !== p.quietEnd, { message: "start and end differ" });
export type NotificationPrefs = z.infer<typeof NotificationPrefs>;
/**
 * `PUT /api/notifications/prefs` (#188 review 5): only the fields being changed — the server merges them into what is
 * stored, so a page never overwrites what another page (or tab) saved meanwhile. Quiet hours go as a pair; the merged
 * result must still be valid. The same field from two places: the later write wins.
 */
export const SaveNotificationPrefsRequest = z
  .object({
    quietStart: ClockTime.nullable(),
    quietEnd: ClockTime.nullable(),
    timeZone: z.string().min(1).max(64),
    memoryProposals: z.boolean(),
    memoryApplied: z.boolean(),
    memoryFailed: z.boolean(),
    researchDone: z.boolean(),
    researchFailed: z.boolean(),
    videoDone: z.boolean(),
    videoFailed: z.boolean(),
    composeDone: z.boolean(),
    composeFailed: z.boolean(),
    meetingDone: z.boolean(),
    meetingFailed: z.boolean(),
    /** A page may send back the revision it read; it is ignored (the server counts). */
    rev: z.number().int().nonnegative(),
  })
  .partial()
  .strict()
  .refine((p) => "quietStart" in p === "quietEnd" in p, { message: "quiet hours go as a pair" });
export type SaveNotificationPrefsRequest = z.infer<typeof SaveNotificationPrefsRequest>;

/** A browser's push subscription (`PushSubscription.toJSON()`), plus a short device label. */
export const PushSubscriptionRequest = z.object({
  endpoint: z.string().max(2048),
  keys: z.object({
    p256dh: z.string().regex(/^[A-Za-z0-9_-]{80,100}={0,2}$/),
    auth: z.string().regex(/^[A-Za-z0-9_-]{16,32}={0,2}$/),
  }),
  label: z.string().trim().min(1).max(40),
  /**
   * Replace this session's device with that id in the same transaction (the browser renewed its subscription):
   * if registering fails, the old registration is still there.
   */
  replaces: z.uuid().optional(),
  /**
   * Required: the tag of the session the caller believes it is registering for (read from `GET /api/push/devices`
   * by the page, or the stored binding by the service worker). If the browser has meanwhile signed in to another
   * session or account — another tab, an expired session — the server refuses (409 `session_changed`) instead of
   * binding the device to whoever is signed in now.
   */
  sessionTag: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
});
export type PushSubscriptionRequest = z.infer<typeof PushSubscriptionRequest>;

/** One of the user's devices that receives push. `current` = registered by this login session. */
export const PushDevice = z.object({
  id: z.string(),
  label: z.string(),
  createdAt: z.number().int(),
  lastSentAt: z.number().int().nullable(),
  current: z.boolean(),
});
export type PushDevice = z.infer<typeof PushDevice>;
/**
 * `sessionTag`: an opaque tag of the caller's login session (not derivable from the cookie, different for every
 * session). The page stores it with its subscription so a later recovery only ever re-registers for the same
 * session.
 */
export const PushDeviceList = z.object({ devices: z.array(PushDevice), sessionTag: z.string() });
export type PushDeviceList = z.infer<typeof PushDeviceList>;
/** "Is this endpoint (its SHA-256, hex) the one registered by my session?" — answered without revealing anything else. */
export const PushCheckRequest = z.object({ endpointHash: z.string().regex(/^[0-9a-f]{64}$/) });
export const PushCheckResponse = z.object({ match: z.boolean() });
export const PushKey = z.object({ publicKey: z.string() });

/** What the service worker receives (JSON push payload). */
export const PushPayload = z.object({
  title: z.string(),
  body: z.string(),
  url: z.string(),
  /** Notification id (absent for a bundle). */
  id: z.string().optional(),
  tag: z.string(),
});
export type PushPayload = z.infer<typeof PushPayload>;
