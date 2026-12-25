/**
 * How long a run's events are kept for a replay (`Last-Event-ID`) after the run ended: an hour (`RunManager`
 * `eventsExpired` — the stream then answers 410 — and `purgeEvents`; #362 round 5: a place list's update is a unit of
 * its judgement only while it can be replayed, conversations/store.ts `replayableUpdates`).
 */
export const EVENT_RETENTION_MS = 3600_000;
