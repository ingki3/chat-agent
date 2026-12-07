import { MeetingStreamEvent } from "@agentlee/shared";
import { ApiError } from "../api.js";

/**
 * 회의록 모드's live panel (#273 stage ③): one page following one meeting over server-sent events
 * (`GET /api/meetings/:id/events`). Every `meeting` event is the whole state (the view and the whole masked
 * transcript): the page replaces what it shows with it, in the order this connection delivers them — a late event of
 * a connection already closed is dropped (review R1). Control events: `end` (closed for good, never reopened) and
 * `evicted` (a fifth page of the meeting took this one's place: not reopened by itself — the page offers "다시 보기").
 * Anything else that ends the stream: the source is closed, the meeting read once through the standard API — at most
 * `MEETING_CHECK_MS`, then given up as a passing failure; cancelled when the page goes (review r1 P2) — (a refusal
 * 401/403/404: stopped for good — the switch off, access gone, deleted), else one timer reconnects after
 * 1 → 3 → 9 → 30 s. No polling.
 */

export const MEETING_RETRY_MS = [1000, 3000, 9000, 30_000] as const;
/** The look after a failure waits at most this long (then the reconnection goes on as after a network failure). */
export const MEETING_CHECK_MS = 10_000;

/** The wait before the `attempt`-th reconnection (0-based), the last one repeated. */
export const meetingRetryMs = (attempt: number): number =>
  MEETING_RETRY_MS[Math.min(Math.max(0, attempt), MEETING_RETRY_MS.length - 1)]!;

/** A refusal for good: the stream is not opened again. */
export const meetingRefusedForGood = (status: number | undefined): boolean =>
  status === 401 || status === 403 || status === 404;

export type MeetingFollowPhase = "connecting" | "live" | "retrying" | "ended" | "evicted" | "refused";
export type MeetingFollowState = { phase: MeetingFollowPhase; error?: unknown };

/** What the follower needs of the browser (tests give fakes). */
export type EventSourceLike = {
  addEventListener(type: string, fn: (e: MessageEvent<string>) => void): void;
  close(): void;
  onerror: ((e: Event) => void) | null;
};
export type MeetingFollowDeps = {
  open: (url: string) => EventSourceLike;
  /**
   * After a stream error: the meeting's state asked once — `{ ok: true }`, or the refusal's HTTP status (undefined for
   * a network failure). Never applied to what is shown (review R1: the next stream's first event is). `signal` aborts
   * it (its deadline passed, or the page went).
   */
  check: (signal: AbortSignal) => Promise<{ ok: true } | { ok: false; status?: number; error: unknown }>;
  onData: (ev: MeetingStreamEvent) => void;
  onState: (s: MeetingFollowState) => void;
  /**
   * The connection let go (#286 stage 2): every end of it — a reconnection, a refusal, `end`, `evicted`, the page going.
   * What only the stream shows (the provisional lines) goes with it; a late event of it is dropped already.
   */
  onDrop?: () => void;
  onOpen?: () => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
};

/**
 * The look as the panel makes it (replan after review r3): the standard read of the meeting (`meetingsApi.view` —
 * `ask`, with its login re-check, the outer login's renewal and its refusal texts), nothing judged here. Its refusal
 * (`ApiError`) carries the status the follower stops on (401/403/404); anything else — another status, the network,
 * the deadline, a refusal whose body never ends (read as the deadline) — is a passing failure.
 */
export function viewCheck(view: (signal: AbortSignal) => Promise<unknown>): MeetingFollowDeps["check"] {
  return async (signal) => {
    try {
      await view(signal);
      return { ok: true };
    } catch (error) {
      return { ok: false, error, ...(error instanceof ApiError ? { status: error.status } : {}) };
    }
  };
}

export const meetingEventsUrl = (id: string) => `/api/meetings/${encodeURIComponent(id)}/events`;

export class MeetingFollow {
  private source: EventSourceLike | null = null;
  /** The connection now: events of an older one are dropped. */
  private gen = 0;
  private attempt = 0;
  private timer: unknown;
  /**
   * The last look after a failure: its cancel and its deadline. Its signal ends at the first of the deadline, the
   * next connection, the page going — what the look started (`ask`'s outer-login check) is dropped then, never acted
   * on late (review r4, r5).
   */
  private look: { abort: AbortController; deadline: unknown } | null = null;
  private stopped = false;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (t: unknown) => void;

  constructor(
    private readonly id: string,
    private readonly deps: MeetingFollowDeps,
  ) {
    this.setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = deps.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  /** The page went away: nothing more is opened, asked or shown. */
  stop(): void {
    this.stopped = true;
    this.drop();
  }

  /** "다시 보기" (after `evicted`, or a refusal): a fresh connection now. */
  reopen(): void {
    this.stopped = false;
    this.attempt = 0;
    this.connect();
  }

  /** The source closed, the pending timer and look gone; a late event or answer of them is dropped from now on. */
  private drop(): void {
    this.gen++;
    this.deps.onDrop?.();
    this.source?.close();
    this.source = null;
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
    if (this.look) {
      if (this.look.deadline !== undefined) this.clearTimer(this.look.deadline);
      this.look.abort.abort();
      this.look = null;
    }
  }

  private connect(): void {
    this.drop();
    if (this.stopped) return;
    const gen = this.gen;
    const es = this.deps.open(meetingEventsUrl(this.id));
    this.source = es;
    this.deps.onState({ phase: this.attempt ? "retrying" : "connecting" });
    const mine = () => gen === this.gen && !this.stopped;
    es.addEventListener("open", () => {
      if (mine()) this.deps.onOpen?.();
    });
    es.addEventListener("meeting", (e) => {
      if (!mine()) return;
      let parsed: ReturnType<typeof MeetingStreamEvent.safeParse>;
      try {
        parsed = MeetingStreamEvent.safeParse(JSON.parse(e.data));
      } catch {
        return;
      }
      if (!parsed.success) return;
      this.attempt = 0;
      this.deps.onData(parsed.data);
      this.deps.onState({ phase: "live" });
    });
    es.addEventListener("end", () => {
      if (!mine()) return;
      this.drop();
      this.deps.onState({ phase: "ended" });
    });
    es.addEventListener("evicted", () => {
      if (!mine()) return;
      this.drop();
      this.deps.onState({ phase: "evicted" });
    });
    es.onerror = () => {
      if (!mine()) return;
      // The browser's own reconnection is never used: one timer of ours, after one look at the meeting.
      this.drop();
      const after = this.gen;
      const abort = new AbortController();
      let answered = false;
      const answer = (r: Awaited<ReturnType<MeetingFollowDeps["check"]>>) => {
        if (answered) return;
        answered = true;
        this.afterCheck(after, r);
      };
      // The look's signal ends at the first of: its deadline, the next connection, the page going (review r5) — so
      // what it started (`ask`'s outer-login check) is never acted on after it. Answered by then, the deadline only
      // ends the signal: no second state change, no second reconnection.
      const deadline = this.setTimer(() => {
        if (this.look?.abort === abort) this.look.deadline = undefined;
        abort.abort();
        answer({ ok: false, error: new Error("meeting_check_timeout") });
      }, MEETING_CHECK_MS);
      this.look = { abort, deadline };
      void this.deps.check(abort.signal).then(answer, (error: unknown) => answer({ ok: false, error }));
    };
  }

  private afterCheck(gen: number, r: Awaited<ReturnType<MeetingFollowDeps["check"]>>): void {
    if (gen !== this.gen || this.stopped) return;
    if (!r.ok && meetingRefusedForGood(r.status)) {
      this.deps.onState({ phase: "refused", error: r.error });
      return;
    }
    const wait = meetingRetryMs(this.attempt++);
    this.deps.onState({ phase: "retrying", ...(r.ok ? {} : { error: r.error }) });
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      if (gen === this.gen && !this.stopped) this.connect();
    }, wait);
  }
}
