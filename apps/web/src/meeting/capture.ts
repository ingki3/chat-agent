/**
 * 회의록 모드's sound sources (#277 stage ②): the microphone alone, the meeting tab with the microphone, or the meeting
 * tab alone. The microphone alone is today's path (lock L2): the raw microphone stream goes to the recorder as before.
 * The tab modes ask for a browser tab's audio (`getDisplayMedia`, its video stopped at once), and mix what they got in
 * one AudioContext — a gain of 1.0 per source into one destination, an analyser per source for the level bars (L5).
 * Nothing else is done to the sound: no processing of our own, no speaker hints (확정 사항 3).
 *
 * Whatever is opened is closed again on any failure before the recording takes it (L7); `close()` stops every source
 * and display track (the video too) and the destination's, and closes the context, once.
 */

export type SourceMode = "mic" | "tab_mic" | "tab";
export type TabMode = Exclude<SourceMode, "mic">;
export type Levels = { mic: number | null; tab: number | null };

/** The tab modes' sources, mixed: what the recorder records (`stream`) and the original tracks it watches. */
export type Capture = {
  mode: TabMode;
  /** The mix (the destination's stream). */
  stream: MediaStream;
  /** The microphone's own track (tab + microphone), or null. */
  mic: MediaStreamTrack | null;
  /** The tab's own audio track. */
  tab: MediaStreamTrack;
  /** Each source's level now (RMS, 0–1); null for a source it does not have, or once closed. */
  levels(): Levels;
  /** The mixing context (#286: the live tap reads the mix in it). */
  context?: AudioContext;
  /** Every track stopped and the context closed — once, however often it is called. */
  close(): void;
};

/** What the recorder is handed: the raw microphone stream (microphone mode) or a tab capture. */
export type Source = MediaStream | Capture;

export const isCapture = (s: Source): s is Capture =>
  typeof (s as Partial<Capture>).close === "function" && typeof (s as Partial<Capture>).levels === "function";

export function closeSource(s: Source): void {
  if (isCapture(s)) s.close();
  else for (const t of s.getTracks()) t.stop();
}

export type CaptureFailure = "cancelled" | "no_tab_audio" | "mic_denied" | "capture_failed";
export class CaptureError extends Error {
  constructor(readonly kind: CaptureFailure) {
    super(kind);
    this.name = "CaptureError";
  }
}

/** The start screen's words for each failure (review R8: a refused or cancelled share is one case). */
export const CAPTURE_FAILURE_TEXT: Record<CaptureFailure, string> = {
  cancelled: "회의 탭 공유를 받지 못했어요. 다시 시도해 주세요.",
  no_tab_audio: "회의 탭을 고르고 '탭 오디오 공유'를 켜 주세요.",
  mic_denied: "마이크를 쓸 수 없어요. 브라우저의 마이크 권한과 연결된 마이크를 확인해 주세요.",
  capture_failed: "회의 탭 소리를 받을 수 없어요.",
};

/** The microphone, echo cancellation on (Chrome's default, said explicitly — lock L2, review R10). */
export const MIC_CONSTRAINTS: MediaStreamConstraints = { audio: { echoCancellation: true } };

/**
 * The tab's sound as it plays (stage ①: Chrome's echo cancellation, noise suppression and gain control change it),
 * still heard by the user; only a browser tab, never this app's own tab, no switching to another one while shared
 * (not measured; 확정 사항 2: no reconnecting), never the system's or a window's sound. The keys standard TypeScript does
 * not know yet go in as they are.
 */
export const DISPLAY_CONSTRAINTS = {
  video: true,
  audio: {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    suppressLocalAudioPlayback: false,
  },
  selfBrowserSurface: "exclude",
  preferCurrentTab: false,
  surfaceSwitching: "exclude",
  systemAudio: "exclude",
  windowAudio: "exclude",
  monitorTypeSurfaces: "exclude",
} as const;

export const NO_TAB_AUDIO = "데스크톱 Chrome에서만 회의 탭 소리를 받을 수 있어요";

/** How long the mixing context may take to start (it is created after the share and the microphone were asked for). */
export const RESUME_MS = 3000;

type Media = Pick<MediaDevices, "getUserMedia" | "getDisplayMedia" | "getSupportedConstraints">;
type Env = { media: Media; AudioContext: typeof AudioContext; resumeMs?: number };

const browserEnv = (): Env => ({ media: navigator.mediaDevices, AudioContext: window.AudioContext });

/**
 * Why this browser cannot take a tab's sound (a Korean sentence), or null when it can (lock L3: standard features
 * only, no browser names — a share of a tab's audio, `suppressLocalAudioPlayback` known, Web Audio).
 */
export function tabAudioSupport(): string | null {
  try {
    if (typeof window === "undefined" || typeof navigator === "undefined") return NO_TAB_AUDIO;
    const md = navigator.mediaDevices as Partial<MediaDevices> | undefined;
    if (!md || typeof md.getDisplayMedia !== "function" || typeof md.getSupportedConstraints !== "function")
      return NO_TAB_AUDIO;
    const known = md.getSupportedConstraints() as MediaTrackSupportedConstraints & {
      suppressLocalAudioPlayback?: boolean;
    };
    if (!known.suppressLocalAudioPlayback) return NO_TAB_AUDIO;
    if (typeof window.AudioContext !== "function") return NO_TAB_AUDIO;
    return null;
  } catch {
    return NO_TAB_AUDIO;
  }
}

const rms = (a: AnalyserNode, buf: Float32Array<ArrayBuffer>): number | null => {
  try {
    a.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    return Math.sqrt(sum / buf.length);
  } catch {
    return null;
  }
};

/**
 * The chosen sources, opened: the microphone mode's raw stream (as today), or a tab capture. The first thing awaited
 * in the tab modes is the share itself (review R8: the click's user activation). Fails with a `CaptureError`, having
 * closed whatever it opened.
 */
export async function openSource(mode: SourceMode, env: Env = browserEnv()): Promise<Source> {
  if (mode === "mic") {
    try {
      return await env.media.getUserMedia(MIC_CONSTRAINTS);
    } catch {
      throw new CaptureError("mic_denied");
    }
  }
  return openCapture(mode, env);
}

export async function openCapture(mode: TabMode, env: Env = browserEnv()): Promise<Capture> {
  let display: MediaStream;
  try {
    display = await env.media.getDisplayMedia(DISPLAY_CONSTRAINTS as unknown as DisplayMediaStreamOptions);
  } catch (e) {
    // Cancelled in the picker, or refused (lock L3/R8: the same words for both).
    throw new CaptureError(
      e instanceof Error && e.name === "NotAllowedError" ? "cancelled" : "capture_failed",
    );
  }
  // Everything opened from here on is this capture's alone (review r1 P2): the share's tracks, the microphone's, the
  // mix's destination and the context — stopped and closed by `shut`, once each, whether the start fails or the
  // recording ends (the recorder never stops the mix's track itself).
  let mic: MediaStream | null = null;
  let ctx: AudioContext | null = null;
  let dest: MediaStreamAudioDestinationNode | null = null;
  let shut = false;
  const stopped = new Set<MediaStreamTrack>();
  const stop = (t: MediaStreamTrack) => {
    if (stopped.has(t)) return;
    stopped.add(t);
    try {
      t.stop();
    } catch {
      // already stopped
    }
  };
  const close = () => {
    if (shut) return;
    shut = true;
    for (const s of [display, mic, dest?.stream]) for (const t of s?.getTracks() ?? []) stop(t);
    try {
      void ctx?.close().catch(() => {});
    } catch {
      // a context that cannot close changes nothing more
    }
  };
  const fail = (kind: CaptureFailure): never => {
    close();
    throw new CaptureError(kind);
  };
  // Lock L4: a browser tab with its sound only. A window, a screen, a share without sound — or without video, so no
  // surface to tell — is refused; this attempt's tracks are stopped and another choice may follow (review R8).
  let tab: MediaStreamTrack | undefined;
  try {
    const video = display.getVideoTracks()[0];
    const surface = (video?.getSettings() as (MediaTrackSettings & { displaySurface?: string }) | undefined)
      ?.displaySurface;
    tab = display.getAudioTracks()[0];
    if (surface !== "browser" || !tab) return fail("no_tab_audio");
    // The video is never needed: stopped at once (stage ①: the sound goes on).
    for (const v of display.getVideoTracks()) stop(v);
  } catch (e) {
    if (e instanceof CaptureError) throw e;
    return fail("capture_failed");
  }
  if (mode === "tab_mic") {
    try {
      mic = await env.media.getUserMedia(MIC_CONSTRAINTS);
    } catch {
      return fail("mic_denied");
    }
  }
  try {
    const c = (ctx = new env.AudioContext());
    const out = (dest = c.createMediaStreamDestination());
    const tap = (s: MediaStream) => {
      const src = c.createMediaStreamSource(s);
      const gain = c.createGain();
      gain.gain.value = 1;
      src.connect(gain);
      gain.connect(out);
      const analyser = c.createAnalyser();
      analyser.fftSize = 1024;
      gain.connect(analyser);
      return { analyser, buf: new Float32Array(analyser.fftSize) };
    };
    const tabTap = tap(display);
    const micTap = mic ? tap(mic) : null;
    // Started now; it may not be allowed to (the click was a while ago — review R8): then no meeting is made.
    let wait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      c.resume().catch(() => {}),
      new Promise<void>((r) => (wait = setTimeout(r, env.resumeMs ?? RESUME_MS))),
    ]);
    clearTimeout(wait);
    if (c.state !== "running") return fail("capture_failed");
    return {
      mode,
      stream: out.stream,
      mic: mic?.getAudioTracks()[0] ?? null,
      tab,
      context: c,
      levels: () =>
        shut
          ? { mic: null, tab: null }
          : { mic: micTap ? rms(micTap.analyser, micTap.buf) : null, tab: rms(tabTap.analyser, tabTap.buf) },
      close,
    };
  } catch (e) {
    if (e instanceof CaptureError) throw e;
    return fail("capture_failed");
  }
}
