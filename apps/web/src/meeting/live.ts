import { MEETING_LIVE } from "@agentlee/shared";

/**
 * 회의록 모드 실시간 잠정 문장 (#286, P4·Q1): the recording tab's live tap. The very signal the recorder records — the
 * microphone mode's raw stream in the level meter's context, a tab mode's final mix in its capture's context — goes
 * through an AudioWorklet (`/meeting-live-tap.js`, no output: nothing is played) to here, is converted to 16 kHz mono
 * s16 and sent about one second at a time (`PUT /api/meetings/:id/live`). The confirmed recording never depends on it:
 * it is opened after the recorder started, any failure stops only it, and it stops the moment the recording is being
 * finished or dropped.
 *
 * Where a sample belongs (Q1): every recorder start that succeeded is noted against the context's running frame count
 * (`boundary`) — the worklet stamps each block with the frame of its first sample — so a frame's header says the piece
 * being recorded when its samples were captured and the place inside that piece (0 where it began). A frame crossing a
 * boundary is split there; samples sent before a boundary was known go under the earlier piece, and the next piece's
 * first frame then does not start at 0 — the server sees the hole and starts its tail again.
 */

const OUT_RATE = MEETING_LIVE.rate;
/** The worklet's module, served as a plain file (the app's CSP allows no blob: script). */
export const LIVE_TAP_URL = "/meeting-live-tap.js";
export const LIVE_TAP_NAME = "meeting-live-tap";

/**
 * One frame: its piece, its first sample's place in the piece, and in the tab's one sample stream (`at`: 16 kHz samples
 * from the context's start — a frame lost anywhere, at a piece's edge too, leaves a jump the server sees: PR #293 r1).
 */
export type LiveFrame = { seq: number; sample: number; at: number; pcm: Int16Array; reset?: boolean };

/**
 * The context's samples (`inRate`) to 16 kHz s16, and into frames of at most `frameSamples` placed on the recorder's
 * pieces. Output sample `n` is the mean of the context frames `f` with `floor(f · 16000 / inRate) = n` (after a
 * 7 kHz low-pass), so its place is exact in context frames whatever the rate. A jump in the context frames (the tap's
 * input paused) is a hole: the frame being built is sent and the next one starts where the sound starts again.
 */
export class LiveFramer {
  private bounds: { seq: number; at: number }[] = [];
  private pend: { at: number; data: number[] } | undefined;
  /** The output sample being averaged, its sum and count; the next context frame expected. */
  private cur = -1;
  private sum = 0;
  private cnt = 0;
  private nextFrame = -1;
  /** Everything before this output index was sent. */
  private sentTo = 0;
  /** A boundary noted after samples past it were sent (PR #293 r2): the next frame says so (`reset`). */
  private resetNext = false;
  /**
   * Context frames before this one are dropped (PR #293 r8): the worklet's block being built when the context stopped
   * still holds sound from before it, and comes with the first sound after it.
   */
  private dropBefore = -1;
  /** The low-pass (a biquad, RBJ Butterworth) and its state. */
  private readonly lp: { b0: number; b1: number; b2: number; a1: number; a2: number } | undefined;
  private x1 = 0;
  private x2 = 0;
  private y1 = 0;
  private y2 = 0;

  constructor(
    private readonly inRate: number,
    private readonly frameSamples: number = MEETING_LIVE.frameSamples,
  ) {
    if (!(inRate >= OUT_RATE)) throw new Error("rate");
    if (inRate > OUT_RATE) {
      const w0 = (2 * Math.PI * 7000) / inRate;
      const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
      const c = Math.cos(w0);
      const a0 = 1 + alpha;
      this.lp = {
        b0: (1 - c) / 2 / a0,
        b1: (1 - c) / a0,
        b2: (1 - c) / 2 / a0,
        a1: (-2 * c) / a0,
        a2: (1 - alpha) / a0,
      };
    }
  }

  /** The output index of a context frame (the first output sample at or after it). */
  outAt(frame: number): number {
    return Math.ceil((frame * OUT_RATE) / this.inRate);
  }

  /** The first context frame of output sample `n` (the inverse of `outAt`). */
  private frameOf(n: number): number {
    let f = Math.ceil((n * this.inRate) / OUT_RATE);
    while (f > 0 && Math.floor(((f - 1) * OUT_RATE) / this.inRate) >= n) f--;
    while (Math.floor((f * OUT_RATE) / this.inRate) < n) f++;
    return f;
  }

  /** A recorder start that succeeded: piece `seq` begins at this context frame. */
  boundary(seq: number, frame: number): void {
    const at = this.outAt(frame);
    // Samples past it already went under the piece before: what was sent from here on is uncertain — the next frame
    // tells the server, which starts its tail again (PR #293 r2).
    if (at < this.sentTo) this.resetNext = true;
    this.bounds.push({ seq, at });
  }

  private filter(v: number): number {
    const f = this.lp;
    if (!f) return v;
    const y = f.b0 * v + f.b1 * this.x1 + f.b2 * this.x2 - f.a1 * this.y1 - f.a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = v;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }

  private emitSample(n: number, v: number, out: LiveFrame[]): void {
    const s = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    if (this.pend && this.pend.at + this.pend.data.length !== n) this.flush(out);
    this.pend ??= { at: n, data: [] };
    this.pend.data.push(s);
    if (this.pend.data.length >= this.frameSamples) this.flush(out);
  }

  /** The samples being built, sent: split at the boundaries, each part under its piece (none before the first). */
  flush(out: LiveFrame[] = []): LiveFrame[] {
    const p = this.pend;
    this.pend = undefined;
    if (!p?.data.length) return out;
    const end = p.at + p.data.length;
    this.sentTo = Math.max(this.sentTo, end);
    for (const [i, b] of this.bounds.entries()) {
      const until = this.bounds[i + 1]?.at ?? Infinity;
      const from = Math.max(p.at, b.at);
      const to = Math.min(end, until);
      if (to <= from) continue;
      out.push({
        seq: b.seq,
        sample: from - b.at,
        at: from,
        pcm: Int16Array.from(p.data.slice(from - p.at, to - p.at)),
        ...(this.resetNext ? { reset: true } : {}),
      });
      this.resetNext = false;
    }
    return out;
  }

  /**
   * The context stopped running (`suspended`, `interrupted` — PR #293 replan 2, RT7): the sound meanwhile is lost while
   * its clock may stand still, so the stream's places would join both sides. What is being built is dropped, and the
   * first frame after it says so (`reset`): the server starts its tail again.
   *
   * `atFrame` (PR #293 r8): the context's frame where it stopped. The worklet still holds the sound before it in the
   * block it was building and sends it with the first sound after it; every context frame before it is dropped (from
   * the first whole output sample at or after it), so the frame with `reset` holds sound from after it only.
   */
  interrupt(atFrame?: number): void {
    if (typeof atFrame === "number" && Number.isFinite(atFrame) && atFrame >= 0)
      this.dropBefore = Math.max(this.dropBefore, this.frameOf(this.outAt(atFrame)));
    this.pend = undefined;
    this.cur = -1;
    this.cnt = 0;
    this.sum = 0;
    this.nextFrame = -1;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
    this.resetNext = true;
  }

  /** A block from the worklet (its first sample's context frame): the frames it completes. */
  push(frame: number, data: Float32Array): LiveFrame[] {
    const out: LiveFrame[] = [];
    // Sound from before the context stopped (PR #293 r8): a block wholly before it goes, one across it loses its front.
    const skip = frame < this.dropBefore ? Math.min(data.length, this.dropBefore - frame) : 0;
    if (skip === data.length && data.length) return out;
    if (this.nextFrame >= 0 && frame + skip !== this.nextFrame) {
      // A hole in the input: what is being averaged and built goes now, the filter starts again.
      if (this.cnt) this.emitSample(this.cur, this.sum / this.cnt, out);
      this.flush(out);
      this.cur = -1;
      this.cnt = 0;
      this.sum = 0;
      this.x1 = this.x2 = this.y1 = this.y2 = 0;
    }
    for (let i = skip; i < data.length; i++) {
      const f = frame + i;
      const n = Math.floor((f * OUT_RATE) / this.inRate);
      if (n !== this.cur) {
        if (this.cnt) this.emitSample(this.cur, this.sum / this.cnt, out);
        this.cur = n;
        this.sum = 0;
        this.cnt = 0;
      }
      this.sum += this.filter(data[i]!);
      this.cnt++;
    }
    this.nextFrame = frame + data.length;
    return out;
  }

  /** Output samples sent so far end here (tests). */
  get sent(): number {
    return this.sentTo;
  }
}

/** What the tap needs of the page: the context, the stream it records, and how a frame is sent. */
export type LiveTapEnv = {
  ctx: AudioContext;
  stream: MediaStream;
  /** Sends one frame; rejects with `{ status, code }` (an `ApiError`) or anything else (the network). */
  send: (frame: LiveFrame, signal: AbortSignal) => Promise<unknown>;
  /** Tests: the worklet module and the clock. */
  moduleUrl?: string;
  now?: () => number;
};

/**
 * Refusals that end the provisional lines for this recording (Q8): no retry. `meeting_live_order` and
 * `meeting_live_ahead` (the server has not got the pieces before it yet — PR #293 r4) only drop that frame.
 */
const PERMANENT = new Set([400, 401, 403, 404, 409, 413, 415]);
/** One frame's request at most this long. */
const REQUEST_MS = 5000;
/** Frames waiting while one is sent, at most (older ones go: a hole the server sees). */
const QUEUE_MAX = 3;
const BACKOFF_MS = [1000, 2000, 4000, 8000, 16_000, 30_000];

export type LiveSenderState = "starting" | "on" | "paused" | "off";

/** One recording's live tap: opened after the recorder, stopped with it (or by a refusal) — never the recording's failure. */
export class LiveSender {
  /** Readable by tests: let go once stopped. */
  framer: LiveFramer | undefined;
  private node: AudioWorkletNode | undefined;
  private src: MediaStreamAudioSourceNode | undefined;
  private stopped = false;
  private queue: LiveFrame[] = [];
  private sending = false;
  private pausedUntil = 0;
  private failures = 0;
  private readonly aborts = new Set<AbortController>();
  /** The context's `statechange` listener (RT7), while the tap is open. */
  private onState: (() => void) | undefined;
  /** Boundaries noted before the worklet was ready (the context's frames are counted all the same). */
  private early: { seq: number; frame: number }[] = [];
  state: LiveSenderState = "starting";

  constructor(private readonly env: LiveTapEnv) {}

  private get now(): number {
    return (this.env.now ?? Date.now)();
  }

  /** Opened in the background (the recorder never waits for it); any failure stops only the tap. */
  start(): void {
    void this.open().catch(() => this.stop());
  }

  private async open(): Promise<void> {
    const { ctx, stream } = this.env;
    if (typeof AudioWorkletNode !== "function" || !ctx.audioWorklet) throw new Error("no worklet");
    this.framer = new LiveFramer(ctx.sampleRate);
    for (const b of this.early.splice(0)) this.framer.boundary(b.seq, b.frame);
    // A context not running yet (no user gesture reached it) is asked to; never waited for (it may wait for one).
    if (ctx.state !== "running") void ctx.resume().catch(() => undefined);
    await ctx.audioWorklet.addModule(this.env.moduleUrl ?? LIVE_TAP_URL);
    if (this.stopped) return;
    // RT7: the context leaving `running` drops what is being built; the next frame after it carries `reset`. Where it
    // stopped (r8): the worklet's sound from before it, still in its block, is dropped when it comes.
    this.onState = () => {
      if (ctx.state === "running") return;
      let at: number | undefined;
      try {
        at = Math.round(ctx.currentTime * ctx.sampleRate);
      } catch {
        at = undefined;
      }
      this.framer?.interrupt(at);
    };
    ctx.addEventListener?.("statechange", this.onState);
    const node = new AudioWorkletNode(ctx, LIVE_TAP_NAME, {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
      channelCountMode: "explicit",
      channelInterpretation: "speakers",
    });
    node.port.onmessage = (e: MessageEvent<{ frame: number; data: Float32Array }>) => this.block(e.data);
    const src = ctx.createMediaStreamSource(stream);
    src.connect(node);
    this.node = node;
    this.src = src;
    this.state = "on";
  }

  /** A recorder start that succeeded (Q1): piece `seq` begins at the context's frame now. */
  boundary(seq: number): void {
    if (this.stopped) return;
    let frame: number;
    try {
      frame = Math.round(this.env.ctx.currentTime * this.env.ctx.sampleRate);
    } catch {
      return;
    }
    if (this.framer) this.framer.boundary(seq, frame);
    else this.early.push({ seq, frame });
  }

  private block(b: { frame: number; data: Float32Array } | undefined): void {
    if (this.stopped || !this.framer || !b || !(b.data instanceof Float32Array)) return;
    for (const f of this.framer.push(b.frame, b.data)) this.enqueue(f);
  }

  /** Waiting frames: a few at most; none while backing off (each one dropped is a hole the server sees). */
  enqueue(f: LiveFrame): void {
    if (this.stopped || this.now < this.pausedUntil) return;
    this.queue.push(f);
    while (this.queue.length > QUEUE_MAX) this.queue.shift();
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.stopped) {
        const f = this.queue.shift()!;
        const ac = new AbortController();
        this.aborts.add(ac);
        const deadline = setTimeout(() => ac.abort(), REQUEST_MS);
        try {
          await this.env.send(f, ac.signal);
          this.failures = 0;
          if (this.state === "paused") this.state = "on";
        } catch (e) {
          if (this.stopped) return;
          const status = (e as { status?: unknown }).status;
          const code = (e as { code?: unknown }).code;
          if (code === "meeting_live_order" || code === "meeting_live_ahead") continue;
          if (typeof status === "number" && PERMANENT.has(status)) return this.stop();
          // The network, a busy server, too many: wait, dropping what comes meanwhile.
          this.pausedUntil = this.now + BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)]!;
          this.failures++;
          this.queue = [];
          this.state = "paused";
          return;
        } finally {
          clearTimeout(deadline);
          this.aborts.delete(ac);
        }
      }
    } finally {
      this.sending = false;
    }
  }

  /** Stopped at once (회의 종료 pressed, a failure, the recording dropped, a permanent refusal): nothing more is sent. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.state = "off";
    try {
      if (this.onState) this.env.ctx.removeEventListener?.("statechange", this.onState);
    } catch {
      // a context gone changes nothing
    }
    this.onState = undefined;
    this.queue = [];
    for (const ac of this.aborts) ac.abort();
    try {
      this.node?.port.postMessage("stop");
      this.src?.disconnect();
      this.node?.disconnect();
    } catch {
      // a node already gone changes nothing
    }
    this.node = undefined;
    this.src = undefined;
    // Nothing of it kept (PR #293 r1): the samples being built and the boundaries go with the framer.
    this.framer = undefined;
    this.early = [];
  }

  get active(): boolean {
    return !this.stopped;
  }
}
