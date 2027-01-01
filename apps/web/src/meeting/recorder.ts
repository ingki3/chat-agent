import { MEETING_LIMITS, MEETING_MIME } from "@agentlee/shared";
import { ApiError, meetingsApi } from "../api.js";
import {
  CaptureError,
  closeSource,
  hasMic,
  isCapture,
  isSystem,
  type Capture,
  type Levels,
  type Source,
  type SourceMode,
} from "./capture.js";
import { LiveSender } from "./live.js";

/**
 * 회의록 모드's recorder (#273 stage ②): one per page, outside React, so the microphone stream the new-conversation
 * screen got survives the move to the meeting's own address. Every `pieceSeconds` the running MediaRecorder is
 * stopped and the next one started at once on the same stream (stage ①: gaps of 0–10 ms, every piece playable on
 * its own — `onstop` is not waited for). Pieces go up one after another, each request with a deadline and a few
 * retries; one that keeps failing stops the meeting (확정 사항 4: no resending later). 회의 종료 closes the last
 * piece, closes the microphone as soon as that piece's data is in hand, then waits for the uploads and names the
 * last number.
 *
 * Each recording is its own object (review r1 P1-2): its meeting, its session, its upload queue and its failure
 * belong to it, so a late callback of a recording that was replaced can never send under the next one's meeting.
 *
 * #277: it records the raw microphone stream as before (microphone mode), or a tab capture's mix (`capture.ts`) — then
 * it owns the capture from the moment it is handed over (review R3) and is the one judge of its sources' ends (lock
 * L6): the microphone's end stops the meeting as before; the tab's end is noted (tab + microphone: the recording goes
 * on with the microphone) or, with the tab alone, finishes the meeting normally (확정 사항 2). #301: the system's sound
 * (a shared screen's) goes by the same rules — `tab` below is the shared sound's, a tab's or the system's.
 */

export type RecorderPhase = "recording" | "finishing" | "done" | "failed";
export type RecorderState = {
  conversationId: string;
  startedAt: number;
  phase: RecorderPhase;
  /** Pieces started so far (the current one's number). */
  pieces: number;
  uploaded: number;
  /** Five minutes before the limit: the page says the meeting will finish by itself. */
  nearLimit: boolean;
  /** A fixed code of why it ended other than by 회의 종료 (`meeting_upload_failed`, `meeting_mic_lost`, …). */
  endCode: string | null;
  /** When the recording stopped taking sound (회의 종료, the limit, a failure): its shown length stops there. */
  closedAt: number | null;
  /** What it records (#277, #301): the microphone, or a tab's or the system's sound with it or alone. */
  source: SourceMode;
  /** With the microphone: when the shared sound ended (its first end; the recording went on), or null. */
  tabLostAt: number | null;
  /**
   * The server's code for the stop this tab itself sent (`meeting_upload_failed`, `meeting_mic_lost`), or null: a
   * stopped meeting with any other code was stopped by someone else, and that reason is the one shown (review r1 P2).
   */
  stoppedAs: string | null;
};

/**
 * The page's own end codes (#277, lock L1: never sent, the server's codes unchanged) — shown only once the meeting's
 * normal finish was taken (review R7).
 */
/**
 * The page's own failure codes (#277 tab modes, never sent — the server is told `mic_lost` as before): shown while
 * this tab's recording failed and the server gave no other reason (review r1 P3).
 */
export const WEB_FAIL_TEXT: Record<string, string> = {
  meeting_last_data_lost: "마지막 녹음 데이터를 받지 못해 회의를 멈췄어요. 받아쓴 내용은 남아 있어요.",
};

export const WEB_END_TEXT: Record<string, string> = {
  meeting_tab_lost: "회의 탭 공유가 끝나 녹음을 마쳤어요. 받아쓴 내용은 남아 있어요.",
  meeting_system_lost: "시스템 소리 공유가 끝나 녹음을 마쳤어요. 받아쓴 내용은 남아 있어요.",
  meeting_capture_failed: "녹음 입력에 문제가 생겨 녹음을 마쳤어요. 받아쓴 내용은 남아 있어요.",
};

/** The shared sound's end, where it ends the recording. */
const shareLost = (mode: SourceMode) => (isSystem(mode) ? "meeting_system_lost" : "meeting_tab_lost");

/** Why this browser cannot record a meeting (a Korean sentence), or null when it can. */
export function unsupportedReason(): string | null {
  if (typeof window === "undefined" || !window.isSecureContext)
    return "이 주소에서는 마이크를 쓸 수 없어요. 보안 연결(https)로 열어 주세요.";
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function")
    return "이 브라우저는 마이크를 쓸 수 없어요. 최신 데스크톱 Chrome에서 열어 주세요.";
  if (typeof window.MediaRecorder !== "function" || !MediaRecorder.isTypeSupported(MEETING_MIME))
    return "이 브라우저는 회의 녹음을 지원하지 않아요. 최신 데스크톱 Chrome에서 열어 주세요.";
  return null;
}

const RETRY_MS = [1000, 3000, 9000];
/** One upload request at most this long (then aborted and retried). */
const REQUEST_MS = 20_000;
/** 회의 종료 waits this long for the last piece's data before closing the microphone anyway. */
const LAST_DATA_MS = 3000;
const PERMANENT = new Set([400, 401, 403, 404, 409, 413, 415, 507]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sha256Hex(b: Blob): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", await b.arrayBuffer());
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

type Opts = {
  conversationId: string;
  session: string;
  pieceSeconds: number;
  maxSeconds: number;
  /** Whose it is (#724): it closes when this account leaves the page. */
  account?: string | undefined;
};
type Meter = { ctx: AudioContext; analyser: AnalyserNode; buf: Float32Array<ArrayBuffer> };

/** Why a start failed (#724): its code, and the words for it. */
export type StartFailure = { code: string; text: string };
/** A start as the page shows it: under way, or failed (until that is put away). */
export type StartState = { conversationId: string | null; failed: StartFailure | null };

/**
 * #724: one start, from its press on. The sound it opens is its own until a recording takes it: closed when the start
 * ends any other way — at once when its account leaves, whatever it still waits for.
 */
export class Start {
  private source: Source | null = null;
  private readonly left = new AbortController();
  constructor(
    readonly account?: string,
    readonly conversationId: string | null = null,
  ) {}

  get signal(): AbortSignal {
    return this.left.signal;
  }

  hold(source: Source): void {
    this.source = source;
    if (!this.signal.aborted) return;
    this.close();
    throw new CaptureError("cancelled");
  }

  /** To the recording — unless it was left. A handover that throws leaves the sound here, to be closed. */
  give(hand: (source: Source) => void): void {
    if (!this.source) throw new CaptureError("cancelled");
    hand(this.source);
    this.source = null;
  }

  close(): void {
    this.left.abort();
    const source = this.source;
    this.source = null;
    if (source) closeSource(source);
  }
}

/** One meeting's recording: everything it sends, it sends under its own meeting and session. */
class Recording {
  s: RecorderState;
  private stream: MediaStream | null;
  private rec: MediaRecorder | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private limitTimers: ReturnType<typeof setTimeout>[] = [];
  private readonly pieceMs: number;
  private queue: Promise<void> = Promise.resolve();
  private readonly empty = new Set<number>();
  private lastSeq = 0;
  /** The last piece's data is in hand (its `onstop`). */
  private onLastData: (() => void) | null = null;
  /** The last piece is sent (or the recording failed). */
  private onLast: (() => void) | null = null;
  private failed = false;
  /** Replaced by another recording: its callbacks do nothing any more. */
  private abandoned = false;
  private readonly aborts = new Set<AbortController>();
  /** The input level (stage ③): an analyser on the same stream — none where the browser has no AudioContext. */
  private meter: Meter | null = null;
  /** A tab capture (#277), owned from the handover until `release()`; null in microphone mode and once released. */
  private capture: Capture | null;
  /** Pieces whose recorder was stopped and whose data (`onstop`) has not come yet. */
  private readonly open = new Set<number>();
  /** #286: the live tap for the provisional lines — never the recording's failure; stopped with it. */
  private live: LiveSender | null = null;

  constructor(
    source: Source,
    readonly o: Opts,
    private readonly changed: (r: Recording) => void,
  ) {
    const capture = isCapture(source) ? source : null;
    const stream = capture ? capture.stream : (source as MediaStream);
    this.capture = capture;
    this.stream = stream;
    this.pieceMs = o.pieceSeconds * 1000;
    this.s = {
      conversationId: o.conversationId,
      startedAt: Date.now(),
      phase: "recording",
      pieces: 0,
      uploaded: 0,
      nearLimit: false,
      endCode: null,
      closedAt: null,
      source: capture?.mode ?? "mic",
      tabLostAt: null,
      stoppedAs: null,
    };
    if (!capture) {
      // Microphone mode: as before (lock L2).
      for (const t of stream.getAudioTracks())
        t.addEventListener("ended", () => {
          if (this.s.phase === "recording" && !this.abandoned) void this.finish("meeting_mic_lost");
        });
    } else {
      // The original tracks are watched, never the mix's (it does not end). A track already ended when handed over —
      // the tab closed while the meeting was being made (review R1) — counts at once, before any timer, the meter
      // or the first piece: the tab alone finishes with nothing recorded; with the microphone, it is lost at 00:00.
      capture.mic?.addEventListener("ended", () => this.micEnded());
      capture.tab.addEventListener("ended", () => this.tabEnded());
      if (capture.mic?.readyState === "ended") {
        this.micEnded();
        return;
      }
      if (capture.tab.readyState === "ended") {
        if (!hasMic(capture.mode)) {
          void this.finish(shareLost(capture.mode));
          return;
        }
        this.s = { ...this.s, tabLostAt: this.s.startedAt };
      }
    }
    const max = o.maxSeconds * 1000;
    this.limitTimers = [
      setTimeout(
        () => this.set({ nearLimit: true }),
        Math.max(0, max - MEETING_LIMITS.warnBeforeSeconds * 1000),
      ),
      setTimeout(() => void this.finish("meeting_too_long"), max),
    ];
    // The tab modes' levels come from the capture's own analysers (one AudioContext — review R4).
    if (!capture) this.meter = openMeter(stream);
    // #286 (Q1): the live tap reads the recorded signal in the context that already has it — the meter's (microphone)
    // or the capture's (the final mix). Made before the first piece so its start is noted; opened after it, never
    // delaying `rec.start()`.
    const ctx = capture ? capture.context : this.meter?.ctx;
    if (ctx)
      this.live = new LiveSender({
        ctx,
        stream,
        send: (f, signal) => meetingsApi.live(o.conversationId, f, o.session, signal),
      });
    this.startPiece();
    this.live?.start();
  }

  /** #286: the live tap stopped and let go (PR #293 r1: nothing of it kept by a recording that ended). */
  private stopLive(): void {
    this.live?.stop();
    this.live = null;
  }

  /** The microphone's end (lock L6, both modes with a microphone): the meeting stops, as before. */
  private micEnded(): void {
    if (this.s.phase === "recording" && !this.abandoned) void this.finish("meeting_mic_lost");
  }

  /**
   * The shared sound's end (확정 사항 2): alone, it finishes the meeting normally; with the microphone, its first end is
   * noted and the recording goes on (review R2: noting it and ending the recording are separate). Ignored once the
   * recording is no longer recording, or was replaced.
   */
  private tabEnded(): void {
    if (this.s.phase !== "recording" || this.abandoned) return;
    if (!hasMic(this.s.source)) void this.finish(shareLost(this.s.source));
    else if (this.s.tabLostAt === null) this.set({ tabLostAt: Date.now() });
  }

  /** A recorder that cannot be made or started, or fails (review R3): the microphone's code in microphone mode. */
  private inputLost(): string {
    return this.s.source === "mic" ? "meeting_mic_lost" : "meeting_capture_failed";
  }

  /** Each source's level now (#277 tab modes), or null without a capture. */
  levels(): Levels | null {
    if (this.abandoned || !this.capture) return null;
    return this.capture.levels();
  }

  /** The microphone's level now (RMS, 0–1), or null without a meter or once the microphone is closed. */
  level(): number | null {
    const m = this.meter;
    if (!m || this.abandoned || !this.stream) return null;
    try {
      m.analyser.getFloatTimeDomainData(m.buf);
      let sum = 0;
      for (const v of m.buf) sum += v * v;
      return Math.sqrt(sum / m.buf.length);
    } catch {
      return null;
    }
  }

  private set(patch: Partial<RecorderState>): void {
    if (this.abandoned) return;
    this.s = { ...this.s, ...patch };
    this.changed(this);
  }

  active(): boolean {
    return !this.abandoned && (this.s.phase === "recording" || this.s.phase === "finishing");
  }

  private startPiece(): void {
    if (!this.stream || this.abandoned) return;
    const seq = this.s.pieces + 1;
    let rec: MediaRecorder;
    const parts: Blob[] = [];
    // Made and started in one place (review R3): either failing ends the meeting the way a failed start does.
    try {
      rec = new MediaRecorder(this.stream, { mimeType: MEETING_MIME });
      rec.ondataavailable = (e) => {
        if (e.data.size) parts.push(e.data);
      };
      rec.onstop = () => {
        this.open.delete(seq);
        this.enqueue(seq, new Blob(parts, { type: MEETING_MIME }));
      };
      rec.onerror = () => {
        if (this.s.phase === "recording") void this.finish(this.inputLost());
      };
      rec.start();
    } catch {
      void this.finish(this.inputLost());
      return;
    }
    this.open.add(seq);
    this.rec = rec;
    // #286 (Q1): this piece begins now on the live tap's frames too.
    this.live?.boundary(seq);
    this.set({ pieces: seq });
    this.timer = setTimeout(() => this.rotate(), this.pieceMs);
  }

  /** The piece's end: the next recorder starts right away (not on `onstop`). */
  private rotate(): void {
    const old = this.rec;
    if (!old || this.s.phase !== "recording" || this.abandoned) return;
    old.stop();
    this.startPiece();
  }

  private enqueue(seq: number, blob: Blob): void {
    if (this.abandoned) return;
    // The last piece's data is in hand: the microphone is not needed any more.
    if (seq === this.lastSeq) {
      this.release();
      this.onLastData?.();
    }
    this.queue = this.queue.then(async () => {
      if (this.failed || this.abandoned) return;
      if (blob.size === 0) this.empty.add(seq);
      else if (!(await this.upload(seq, blob))) return this.fail();
      this.set({ uploaded: this.s.uploaded + 1 });
      if (seq === this.lastSeq) this.onLast?.();
    });
  }

  private async upload(seq: number, blob: Blob): Promise<boolean> {
    let sha: string;
    try {
      sha = await sha256Hex(blob);
    } catch {
      return false;
    }
    for (let i = 0; ; i++) {
      if (this.abandoned || this.failed) return false;
      const ac = new AbortController();
      this.aborts.add(ac);
      const deadline = setTimeout(() => ac.abort(), REQUEST_MS);
      try {
        await meetingsApi.upload(this.o.conversationId, seq, blob, this.o.session, sha, ac.signal);
        return true;
      } catch (e) {
        if (e instanceof ApiError && PERMANENT.has(e.status)) return false;
        if (i >= RETRY_MS.length) return false;
        await sleep(RETRY_MS[i]!);
      } finally {
        clearTimeout(deadline);
        this.aborts.delete(ac);
      }
    }
  }

  /** An upload that kept failing: the meeting stops (what was transcribed stays). */
  private fail(): void {
    if (this.failed || this.abandoned) return;
    this.failed = true;
    this.stopLive();
    this.onLast?.();
    clearTimeout(this.timer);
    try {
      if (this.rec && this.rec.state !== "inactive") this.rec.stop();
    } catch {
      // already stopped
    }
    this.release();
    this.set({
      phase: "failed",
      endCode: "meeting_upload_failed",
      closedAt: this.s.closedAt ?? Date.now(),
      stoppedAs: "meeting_upload_failed",
    });
    void meetingsApi.stop(this.o.conversationId, "upload_failed").catch(() => {});
  }

  /**
   * 회의 종료 (or the limit, or the microphone gone): the last piece closed — the microphone with it, as soon as its
   * data is in hand (review r1 P1-6) — then sent, then its number. `code`: why it ended when not by the button.
   */
  async finish(code: string | null = null): Promise<void> {
    if (this.s.phase !== "recording" || this.abandoned) return;
    // #286 (Q8): the live tap stops the moment the recording is being finished.
    this.stopLive();
    this.set({ phase: "finishing", endCode: code, closedAt: Date.now() });
    clearTimeout(this.timer);
    for (const t of this.limitTimers) clearTimeout(t);
    this.lastSeq = this.s.pieces;
    const lastSent = new Promise<void>((r) => (this.onLast = r));
    const lastData = new Promise<boolean>((r) => (this.onLastData = () => r(true)));
    try {
      if (this.rec && this.rec.state !== "inactive") this.rec.stop();
      // The last piece's recorder already stopped (the next one failed to start, review R3): its data is on its way.
      else if (!this.open.has(this.lastSeq)) this.enqueue(this.lastSeq, new Blob([]));
    } catch {
      this.enqueue(this.lastSeq, new Blob([]));
    }
    // Two waits, apart (review r2): the last piece's data — its `onstop` comes a moment later and closes the
    // microphone — within `LAST_DATA_MS`, and then its upload (every request has its own deadline and retries).
    // Data that never comes: the microphone closes, the recording fails and the server is told to stop, once.
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const got = await Promise.race([
      lastData,
      new Promise<boolean>((r) => (deadline = setTimeout(() => r(false), LAST_DATA_MS))),
    ]);
    clearTimeout(deadline);
    if (!got) {
      this.release();
      if (!this.failed && !this.abandoned) {
        this.failed = true;
        // The server is told `mic_lost` in every mode (its reasons are fixed); the tab modes say what happened.
        const code = this.s.source === "mic" ? "meeting_mic_lost" : "meeting_last_data_lost";
        this.set({ phase: "failed", endCode: code, stoppedAs: "meeting_mic_lost" });
        void meetingsApi.stop(this.o.conversationId, "mic_lost").catch(() => {});
      }
      return;
    }
    await lastSent;
    await this.queue;
    this.release();
    if (this.failed || this.abandoned) return;
    // Pieces with nothing in them at the end were never sent: the last one sent is the last.
    let last = this.lastSeq;
    while (last > 0 && this.empty.has(last)) last--;
    try {
      await meetingsApi.finish(this.o.conversationId, last, this.o.session);
      this.set({ phase: "done" });
    } catch {
      // A refused finish (review R7, r2): in the tab modes it says the sending failed — whatever began the end (the
      // microphone, the tab, the limit) — as the stop sent with it does. The microphone mode keeps its code (lock L2).
      const code =
        this.s.source === "mic" ? (this.s.endCode ?? "meeting_upload_failed") : "meeting_upload_failed";
      this.set({ phase: "failed", endCode: code, stoppedAs: "meeting_upload_failed" });
      void meetingsApi.stop(this.o.conversationId, "upload_failed").catch(() => {});
    }
  }

  /** Replaced by a new recording: nothing more of this one is sent or shown; its microphone is closed. */
  abandon(): void {
    this.abandoned = true;
    this.stopLive();
    this.onLast?.();
    for (const ac of this.aborts) ac.abort();
    clearTimeout(this.timer);
    this.release();
  }

  /**
   * The microphone closed (every track, once), the timers gone, the meter with it — and a tab capture closed once
   * (review R3: its reference dropped first, however often this is called).
   */
  private release(): void {
    this.stopLive();
    const capture = this.capture;
    this.capture = null;
    const meter = this.meter;
    this.meter = null;
    try {
      void meter?.ctx.close().catch(() => {});
    } catch {
      // a meter that cannot close changes nothing for the recording
    }
    clearTimeout(this.timer);
    for (const t of this.limitTimers) clearTimeout(t);
    this.limitTimers = [];
    // The microphone mode's raw stream is stopped here; a capture's tracks (the mix's too) only by the capture itself.
    const tracks = capture ? [] : (this.stream?.getTracks() ?? []);
    this.stream = null;
    for (const t of tracks) t.stop();
    capture?.close();
  }
}

/**
 * The level meter (#273 stage ③): an AudioContext analysing the recorded stream (connected to nothing else — nothing
 * is played). Any failure leaves the meter out; the recording itself never depends on it.
 */
function openMeter(stream: MediaStream): Meter | null {
  try {
    if (typeof AudioContext !== "function") return null;
    const ctx = new AudioContext();
    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 1024;
      ctx.createMediaStreamSource(stream).connect(analyser);
      return { ctx, analyser, buf: new Float32Array(analyser.fftSize) };
    } catch {
      void ctx.close().catch(() => {});
      return null;
    }
  } catch {
    return null;
  }
}

class MeetingRecorder {
  private current: Recording | null = null;
  /** #724: the start under way, or the failed one still told of; apart from the recording (another's may go on). */
  private start: Start | null = null;
  private startState: StartState | null = null;
  /** The meeting whose bar — with its 회의 종료 — is in view now. */
  private inView: string | null = null;
  private readonly listeners = new Set<() => void>();

  snapshot = (): RecorderState | null => this.current?.s ?? null;
  starting = (): StartState | null => this.startState;
  viewed = (): string | null => this.inView;

  private readonly tell = (): void => {
    for (const l of this.listeners) l();
  };

  view(conversationId: string, on: boolean): void {
    if (!on && this.inView !== conversationId) return;
    this.inView = on ? conversationId : null;
    this.tell();
  }

  /** `녹음 시작` pressed (#724); null while another start is under way. */
  press(account: string | undefined, conversationId: string | null): Start | null {
    if (this.startState && !this.startState.failed) return null;
    this.start = new Start(account, conversationId);
    this.startState = { conversationId, failed: null };
    this.tell();
    return this.start;
  }

  /** That start is over: its recording began, or why not. False: it was left — nothing of it is anyone's any more. */
  end(start: Start, failed: StartFailure | null): boolean {
    start.close();
    if (start !== this.start) return false;
    this.startState = failed && { conversationId: start.conversationId, failed };
    if (!failed) this.start = null;
    this.tell();
    return true;
  }

  /** A failed start's words put away. */
  forget = (): void => {
    if (!this.startState?.failed) return;
    this.start = this.startState = null;
    this.tell();
  };

  /** #724: signed out, or another account: its start and its recording are closed here, whatever they wait for. */
  leave(account: string): void {
    if (this.start?.account === account) {
      this.start.close();
      this.start = this.startState = null;
    }
    if (this.current?.o.account === account) {
      this.current.abandon();
      this.current = null;
    }
    this.tell();
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  /** Only the current recording's changes reach the page. */
  private readonly notify = (r: Recording): void => {
    if (r === this.current) this.tell();
  };

  /** The input level of this tab's recording of that meeting (null: none to show). */
  level(conversationId: string): number | null {
    const r = this.current;
    return r && r.s.conversationId === conversationId && r.s.phase === "recording" ? r.level() : null;
  }

  /** Each source's level of this tab's recording of that meeting (#277 tab modes; null: none to show). */
  levels(conversationId: string): Levels | null {
    const r = this.current;
    return r && r.s.conversationId === conversationId && r.s.phase === "recording" ? r.levels() : null;
  }

  /** Recording now (or finishing) in this tab — or about to (#724). */
  active(): boolean {
    return !!this.current?.active() || (!!this.startState && !this.startState.failed);
  }

  /** A new recording of the microphone's raw stream or of a tab capture, which it owns from now on (review R3, R4). */
  begin(source: Source, o: Opts): void {
    this.current?.abandon();
    this.current = new Recording(source, o, this.notify);
    this.tell();
  }

  /** 회의 종료 of this tab's recording. */
  async finish(code: string | null = null): Promise<void> {
    await this.current?.finish(code);
  }
}

export const recorder = new MeetingRecorder();

// Leaving the page while recording loses the open piece (and ends the meeting): the browser asks first.
if (typeof window !== "undefined")
  window.addEventListener("beforeunload", (e) => {
    if (recorder.active()) e.preventDefault();
  });
