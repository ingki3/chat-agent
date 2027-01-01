import { DICTATION_LIMITS, MEETING_MIME } from "@agentlee/shared";
import { errorCode } from "../api.js";
import { CAPTURE_FAILURE_TEXT, openSource } from "../meeting/capture.js";
import { watchQuiet, type Hush } from "./quiet.js";

/**
 * Speech into the composer (#477): one recorder per composer, outside React, so what blocks a send (`busy`) is read
 * from it at that very moment. The recording is kept in this page's memory and sent once from 🎤; from the talking panel
 * (#655) the same one is sent again while the server works on another (`dictation_busy`), no new request ten seconds
 * after the first such answer. Its words are handed to the composer (`put`) — before the composer is free again. Each start is an object of its own (`Run`): it ends once
 * (`#end`), and whatever comes late for one that ended — the permission, the last data, the answer — is let go.
 */

export type DictationPhase = "idle" | "asking" | "listening" | "closing" | "writing";
export type DictationNote = { text: string; error: boolean };
export type DictationState = {
  phase: DictationPhase;
  /** When it began to listen (the time shown). */
  startedAt: number;
  /** What became of the last one, until the next start or an edit. */
  note: DictationNote | null;
  /** A send was asked for meanwhile: said beside the composer. */
  held: boolean;
  /** Another recording was being worked on: this one is asked for again (`start`'s `panel`). */
  waiting: boolean;
  /** The panel's (#655), while it listens: the seconds of quiet left until it ends by itself. */
  hush: Hush;
};

export const DICTATION_TEXT = {
  done: "받아쓴 글을 확인하고 보내 주세요. 짧은 말은 빠지거나 다르게 적힐 수 있어요.",
  capped: "2분까지 받아썼어요.",
  held: "받아쓰기가 끝난 뒤에 보낼 수 있어요.",
  short: "너무 짧았어요. 다시 눌러 말해 주세요.",
  silent: "말소리가 들리지 않았어요. 다시 눌러 말해 주세요.",
  lost: "마이크가 끊겼어요. 다시 말해 주세요.",
  busy: "다른 받아쓰기를 처리하고 있어요. 잠시 뒤 다시 말해 주세요.",
  failed: "글로 바꾸지 못했어요. 다시 말해 주세요.",
  denied: "이제 이 계정에서는 음성 입력을 쓸 수 없어요. 쓰던 글은 그대로 있어요.",
  meeting: "회의를 녹음하는 동안에는 쓸 수 없어요",
} as const;

/** Whether this account may use it on this server (`dictationApi.available`): 🎤 is shown only then. */
export const DICTATION_KEY = ["dictation"] as const;

/** What was said, after what the composer holds: not a character of that changes; one space between, if none is there. */
export const appendSaid = (text: string, said: string): string =>
  text === "" || /\s$/.test(text) ? text + said : `${text} ${said}`;

type Run = {
  account: string | undefined;
  stream: MediaStream | null;
  rec: MediaRecorder | null;
  parts: Blob[];
  timer: ReturnType<typeof setTimeout> | undefined;
  request: AbortController;
  capped: boolean;
  /** The talking panel's (#655): quiet ends it, and it is asked again while another recording is worked on. */
  panel: boolean;
  unwatch?: () => void;
};

const IDLE: DictationState = {
  phase: "idle",
  startedAt: 0,
  note: null,
  held: false,
  waiting: false,
  hush: null,
};
const failure = (text: string): DictationNote => ({ text, error: true });

export class Dictation {
  #run: Run | null = null;
  #state = IDLE;
  readonly #listeners = new Set<() => void>();

  constructor(
    private readonly o: {
      /** The recording's words ("": nothing was said); `signal`: given up on. */
      send: (sound: Blob, account: string | undefined, signal: AbortSignal) => Promise<string>;
      /** Puts the words into the composer, rendered when it returns. `capped`: cut at two minutes. */
      put: (said: string, capped: boolean) => void;
      /** The account's screens are locked: nothing goes into them. */
      locked: () => boolean;
    },
  ) {}

  snapshot = (): DictationState => this.#state;
  subscribe = (fn: () => void): (() => void) => {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  };
  #set(patch: Partial<DictationState>): void {
    this.#state = { ...this.#state, ...patch };
    for (const fn of this.#listeners) fn();
  }

  /** From the click until its words are in the composer, or it ended without any: nothing is sent meanwhile. */
  busy(): boolean {
    return this.#run !== null;
  }

  /** Asked to send: true (and said so) while it is busy. */
  refuses(): boolean {
    if (!this.#run) return false;
    if (!this.#state.held) this.#set({ held: true });
    return true;
  }

  /** The composer changed since, or sent: what was said about the last one goes. */
  forget(): void {
    if (this.#state.note) this.#set({ note: null });
  }

  /** `panel`: 3 s of quiet end it, and while another recording is worked on it is asked for again for a while (#655). */
  start(account: string | undefined, panel = false): void {
    if (this.#run) return;
    const run: Run = {
      account,
      stream: null,
      rec: null,
      parts: [],
      timer: undefined,
      request: new AbortController(),
      capped: false,
      panel,
    };
    this.#run = run;
    this.#set({ ...IDLE, phase: "asking" });
    void this.#listen(run);
  }

  async #listen(run: Run): Promise<void> {
    let stream: MediaStream;
    try {
      stream = (await openSource("mic")) as MediaStream;
    } catch {
      return this.#end(run, failure(CAPTURE_FAILURE_TEXT.mic_denied));
    }
    run.stream = stream;
    // Given up on while the permission was asked for: closed at once.
    if (this.#run !== run) return this.#release(run);
    try {
      const lost = () =>
        this.#end(
          run,
          failure(this.#state.phase === "listening" ? DICTATION_TEXT.lost : DICTATION_TEXT.failed),
        );
      const rec = (run.rec = new MediaRecorder(stream, { mimeType: MEETING_MIME }));
      rec.ondataavailable = (e) => {
        if (e.data.size) run.parts.push(e.data);
      };
      // Stopped by `finish`: its data is all here. Stopped by itself: the microphone went.
      rec.onstop = () => {
        if (this.#run !== run) return;
        if (this.#state.phase === "closing" && run.parts.length) void this.#write(run);
        else lost();
      };
      rec.onerror = lost;
      // Silenced by the system (`mute`: a call, another app) is lost too, at once: the words said meanwhile would be
      // missing from a text that looks whole. Only while listening — after 끝내기 the microphone is not needed.
      const muted = () => {
        if (this.#state.phase === "listening") lost();
      };
      for (const t of stream.getAudioTracks()) {
        t.addEventListener("ended", lost);
        t.addEventListener("mute", muted);
      }
      rec.start();
    } catch {
      return this.#end(run, failure(DICTATION_TEXT.lost));
    }
    run.timer = setTimeout(() => {
      run.capped = true;
      this.finish();
    }, DICTATION_LIMITS.maxSeconds * 1000);
    this.#set({ phase: "listening", startedAt: Date.now() });
    if (run.panel)
      run.unwatch = watchQuiet(stream, (hush) => {
        if (this.#run !== run || this.#state.phase !== "listening") return;
        if (hush === 0) this.finish();
        else if (hush !== this.#state.hush) this.#set({ hush });
      });
  }

  /** 끝내기 (or two minutes): the microphone closes now; the recorder's last data is waited for, briefly. */
  finish(): void {
    const run = this.#run;
    if (!run || this.#state.phase !== "listening") return;
    if (Date.now() - this.#state.startedAt < DICTATION_LIMITS.minMs)
      return this.#end(run, failure(DICTATION_TEXT.short));
    clearTimeout(run.timer);
    run.unwatch?.();
    run.timer = setTimeout(() => this.#end(run, failure(DICTATION_TEXT.failed)), DICTATION_LIMITS.lastDataMs);
    this.#set({ phase: "closing", hush: null });
    try {
      run.rec?.stop();
    } catch {
      return this.#end(run, failure(DICTATION_TEXT.failed));
    }
    for (const t of run.stream?.getTracks() ?? []) t.stop();
  }

  async #write(run: Run): Promise<void> {
    this.#set({ phase: "writing" });
    const sound = new Blob(run.parts, { type: "audio/webm" });
    let said: string;
    /** No new request from then on: counted from the first `dictation_busy`. */
    let until = Infinity;
    for (;;) {
      clearTimeout(run.timer);
      run.timer = setTimeout(
        () => this.#end(run, failure(DICTATION_TEXT.failed)),
        DICTATION_LIMITS.requestMs,
      );
      try {
        said = await this.o.send(sound, run.account, run.request.signal);
        break;
      } catch (e) {
        const code = errorCode(e);
        if (code === "dictation_busy" && run.panel && this.#run === run) {
          until = Math.min(until, Date.now() + DICTATION_LIMITS.busyMs);
          this.#set({ waiting: true });
          await new Promise((r) => setTimeout(r, DICTATION_LIMITS.busyEveryMs));
          if (this.#run !== run) return;
          if (Date.now() < until) continue;
        }
        const text =
          code === "dictation_busy"
            ? DICTATION_TEXT.busy
            : code === "dictation_not_allowed"
              ? DICTATION_TEXT.denied
              : DICTATION_TEXT.failed;
        return this.#end(run, failure(text));
      }
    }
    if (this.#run !== run) return;
    if (this.o.locked()) return this.#end(run, null);
    if (!said) return this.#end(run, failure(DICTATION_TEXT.silent));
    // The words first, rendered; only then is the composer free: no moment in which its old text could be sent.
    this.o.put(said, run.capped);
    this.#end(run, {
      text: `${run.capped ? `${DICTATION_TEXT.capped} ` : ""}${DICTATION_TEXT.done}`,
      error: false,
    });
  }

  /** 취소, another screen, the account locked: the microphone closed, the sound and a late answer let go. */
  cancel(): void {
    if (this.#run) this.#end(this.#run, null);
  }

  /** A run's one end. */
  #end(run: Run, note: DictationNote | null): void {
    if (this.#run !== run) return;
    this.#run = null;
    this.#release(run);
    run.request.abort();
    this.#set({ phase: "idle", note, held: false, hush: null });
  }

  #release(run: Run): void {
    clearTimeout(run.timer);
    run.unwatch?.();
    run.parts = [];
    try {
      if (run.rec && run.rec.state !== "inactive") run.rec.stop();
    } catch {
      // already stopped
    }
    for (const t of run.stream?.getTracks() ?? []) t.stop();
    run.stream = run.rec = null;
  }
}
