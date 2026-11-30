import { MEETING_LIMITS, MEETING_MIME } from "@agentlee/shared";
import { ApiError, meetingsApi } from "../api.js";

/**
 * 회의록 모드's recorder (#273 stage ②): one per page, outside React, so the microphone stream the new-conversation
 * screen got survives the move to the meeting's own address. Every `pieceSeconds` the running MediaRecorder is
 * stopped and the next one started at once on the same stream (stage ①: gaps of 0–10 ms, every piece playable on
 * its own — `onstop` is not waited for). Pieces go up one after another, each retried a few times; one that keeps
 * failing stops the meeting (확정 사항 4: no resending later). 회의 종료 closes the last piece, waits for every upload
 * and names the last number. The tracks are closed whenever the recording ends.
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
};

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
const PERMANENT = new Set([400, 401, 403, 404, 409, 413, 415, 507]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function sha256Hex(b: Blob): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", await b.arrayBuffer());
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

class MeetingRecorder {
  private s: RecorderState | null = null;
  private readonly listeners = new Set<() => void>();
  private stream: MediaStream | null = null;
  private rec: MediaRecorder | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private limitTimers: ReturnType<typeof setTimeout>[] = [];
  private session = "";
  private pieceMs = MEETING_LIMITS.pieceSeconds * 1000;
  /** Uploads one after another. */
  private queue: Promise<void> = Promise.resolve();
  /** Pieces that turned out empty (nothing to send). */
  private empty = new Set<number>();
  private lastSeq = 0;
  private onLast: (() => void) | null = null;
  private failed = false;

  snapshot = (): RecorderState | null => this.s;

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(patch: Partial<RecorderState>): void {
    if (!this.s) return;
    this.s = { ...this.s, ...patch };
    for (const l of this.listeners) l();
  }

  /** Recording now (or finishing) in this tab. */
  active(): boolean {
    return this.s?.phase === "recording" || this.s?.phase === "finishing";
  }

  begin(
    stream: MediaStream,
    o: { conversationId: string; session: string; pieceSeconds: number; maxSeconds: number },
  ): void {
    this.release();
    this.stream = stream;
    this.session = o.session;
    this.pieceMs = o.pieceSeconds * 1000;
    this.queue = Promise.resolve();
    this.empty = new Set();
    this.lastSeq = 0;
    this.onLast = null;
    this.failed = false;
    this.s = {
      conversationId: o.conversationId,
      startedAt: Date.now(),
      phase: "recording",
      pieces: 0,
      uploaded: 0,
      nearLimit: false,
      endCode: null,
    };
    for (const t of stream.getAudioTracks())
      t.addEventListener("ended", () => {
        if (this.s?.phase === "recording") void this.finish("meeting_mic_lost");
      });
    const max = o.maxSeconds * 1000;
    this.limitTimers = [
      setTimeout(
        () => this.set({ nearLimit: true }),
        Math.max(0, max - MEETING_LIMITS.warnBeforeSeconds * 1000),
      ),
      setTimeout(() => void this.finish("meeting_too_long"), max),
    ];
    this.startPiece();
    for (const l of this.listeners) l();
  }

  private startPiece(): void {
    if (!this.stream || !this.s) return;
    const seq = this.s.pieces + 1;
    let rec: MediaRecorder;
    try {
      rec = new MediaRecorder(this.stream, { mimeType: MEETING_MIME });
    } catch {
      void this.finish("meeting_mic_lost");
      return;
    }
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => {
      if (e.data.size) parts.push(e.data);
    };
    rec.onstop = () => this.enqueue(seq, new Blob(parts, { type: MEETING_MIME }));
    rec.onerror = () => {
      if (this.s?.phase === "recording") void this.finish("meeting_mic_lost");
    };
    rec.start();
    this.rec = rec;
    this.set({ pieces: seq });
    this.timer = setTimeout(() => this.rotate(), this.pieceMs);
  }

  /** The piece's end: the next recorder starts right away (not on `onstop`). */
  private rotate(): void {
    const old = this.rec;
    if (!old || this.s?.phase !== "recording") return;
    old.stop();
    this.startPiece();
  }

  private enqueue(seq: number, blob: Blob): void {
    this.queue = this.queue.then(async () => {
      if (this.failed || !this.s) return;
      if (blob.size === 0) this.empty.add(seq);
      else if (!(await this.upload(seq, blob))) return this.fail();
      this.set({ uploaded: this.s.uploaded + 1 });
      if (seq === this.lastSeq) this.onLast?.();
    });
  }

  private async upload(seq: number, blob: Blob): Promise<boolean> {
    const id = this.s!.conversationId;
    let sha: string;
    try {
      sha = await sha256Hex(blob);
    } catch {
      return false;
    }
    for (let i = 0; ; i++) {
      try {
        await meetingsApi.upload(id, seq, blob, this.session, sha);
        return true;
      } catch (e) {
        if (e instanceof ApiError && PERMANENT.has(e.status)) return false;
        if (i >= RETRY_MS.length) return false;
        await sleep(RETRY_MS[i]!);
        if (this.failed) return false;
      }
    }
  }

  /** An upload that kept failing: the meeting stops (what was transcribed stays). */
  private fail(): void {
    if (this.failed || !this.s) return;
    this.failed = true;
    this.onLast?.();
    const id = this.s.conversationId;
    clearTimeout(this.timer);
    try {
      if (this.rec && this.rec.state !== "inactive") this.rec.stop();
    } catch {
      // already stopped
    }
    this.release();
    this.set({ phase: "failed", endCode: "meeting_upload_failed" });
    void meetingsApi.stop(id, "upload_failed").catch(() => {});
  }

  /**
   * 회의 종료 (or the limit, or the microphone gone): the last piece closed and sent, then its number. `code`: why it
   * ended when not by the button.
   */
  async finish(code: string | null = null): Promise<void> {
    if (!this.s || this.s.phase !== "recording") return;
    const id = this.s.conversationId;
    this.set({ phase: "finishing", endCode: code });
    clearTimeout(this.timer);
    for (const t of this.limitTimers) clearTimeout(t);
    this.lastSeq = this.s.pieces;
    const lastSent = new Promise<void>((r) => (this.onLast = r));
    try {
      if (this.rec && this.rec.state !== "inactive") this.rec.stop();
      else this.enqueue(this.lastSeq, new Blob([]));
    } catch {
      this.enqueue(this.lastSeq, new Blob([]));
    }
    // The last piece's `onstop` comes a moment later; then every upload before it is done too.
    await Promise.race([lastSent, sleep(15_000)]);
    await this.queue;
    this.release();
    if (this.failed) return;
    // Pieces with nothing in them at the end were never sent: the last one sent is the last.
    let last = this.lastSeq;
    while (last > 0 && this.empty.has(last)) last--;
    try {
      await meetingsApi.finish(id, last, this.session);
      this.set({ phase: "done" });
    } catch {
      this.set({ phase: "failed", endCode: this.s.endCode ?? "meeting_upload_failed" });
      void meetingsApi.stop(id, "upload_failed").catch(() => {});
    }
  }

  /** The microphone closed (every track), the timers gone. */
  private release(): void {
    clearTimeout(this.timer);
    for (const t of this.limitTimers) clearTimeout(t);
    this.limitTimers = [];
    for (const t of this.stream?.getTracks() ?? []) t.stop();
    this.stream = null;
    this.rec = null;
  }
}

export const recorder = new MeetingRecorder();

// Leaving the page while recording loses the open piece (and ends the meeting): the browser asks first.
if (typeof window !== "undefined")
  window.addEventListener("beforeunload", (e) => {
    if (recorder.active()) e.preventDefault();
  });
