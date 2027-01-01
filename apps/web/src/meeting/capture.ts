/**
 * 회의록 모드's sound sources (#277 stage ②): the microphone alone, the meeting tab with the microphone, or the meeting
 * tab alone; #301: the whole Mac's sound (a shared screen's) with the microphone, or alone. The microphone alone is
 * today's path (lock L2): the raw microphone stream goes to the recorder as before. The others ask for a share's
 * audio (`getDisplayMedia`, its video stopped at once), and mix what they got in one AudioContext — a gain of 1.0 per
 * source into one destination, an analyser per source for the level bars (L5).
 * Nothing else is done to the sound: no processing of our own, no speaker hints (확정 사항 3).
 *
 * Whatever is opened is closed again on any failure before the recording takes it (L7); `close()` stops every source
 * and display track (the video too) and the destination's, and closes the context, once.
 */

export type SourceMode = "mic" | "tab_mic" | "tab" | "system_mic" | "system";
export type ShareMode = Exclude<SourceMode, "mic">;
/** Whether the mode records the microphone. */
export const hasMic = (mode: SourceMode): boolean => mode !== "tab" && mode !== "system";
/** Whether the mode's shared sound is the system's (#301) — otherwise, with a share, a tab's. */
export const isSystem = (mode: SourceMode): boolean => mode === "system" || mode === "system_mic";
/** `tab`: the shared sound's — a tab's or the system's. */
export type Levels = { mic: number | null; tab: number | null };

/** A share's sources, mixed: what the recorder records (`stream`) and the original tracks it watches. */
export type Capture = {
  mode: ShareMode;
  /** The mix (the destination's stream). */
  stream: MediaStream;
  /** The microphone's own track (the modes with it), or null. */
  mic: MediaStreamTrack | null;
  /** The shared sound's own audio track (a tab's or the system's). */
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
/** #301: where the words differ for the system's sound. */
const SYSTEM_FAILURE_TEXT: Partial<Record<CaptureFailure, string>> = {
  cancelled:
    "화면 공유를 받지 못했어요. 다시 시도해 주세요. 계속 안 되면 macOS 시스템 설정의 '개인정보 보호 및 보안 > 화면 및 시스템 오디오 녹음'에서 Chrome을 허용해 주세요.",
  no_tab_audio: "전체 화면을 고르고 '시스템 오디오 공유'를 켜 주세요.",
  capture_failed: "시스템 소리를 받을 수 없어요.",
};
export const captureFailureText = (kind: CaptureFailure, mode: SourceMode): string =>
  (isSystem(mode) && SYSTEM_FAILURE_TEXT[kind]) || CAPTURE_FAILURE_TEXT[kind];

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

/**
 * #301: the whole screen's share, for the system's sound — as the tab's but for that. `restrictOwnAudio`: this page's
 * own sound left out where the browser knows it (ignored otherwise: the start screen says it may be recorded).
 */
export const SYSTEM_CONSTRAINTS = {
  ...DISPLAY_CONSTRAINTS,
  video: { displaySurface: "monitor" },
  audio: { ...DISPLAY_CONSTRAINTS.audio, restrictOwnAudio: true },
  systemAudio: "include",
  monitorTypeSurfaces: "include",
} as const;

export const NO_TAB_AUDIO = "데스크톱 Chrome에서만 회의 탭 소리를 받을 수 있어요";
export const NO_SYSTEM_AUDIO = "데스크톱 Chrome에서만 시스템 소리를 받을 수 있어요";

/** How long the mixing context may take to start (it is created after the share and the microphone were asked for). */
export const RESUME_MS = 3000;

type Media = Pick<MediaDevices, "getUserMedia" | "getDisplayMedia" | "getSupportedConstraints">;
type Env = { media: Media; AudioContext: typeof AudioContext; resumeMs?: number };

const browserEnv = (): Env => ({ media: navigator.mediaDevices, AudioContext: window.AudioContext });

/**
 * Whether this browser can take a share's sound (lock L3: standard features only, no browser names): a share and Web
 * Audio; `tab`: also `suppressLocalAudioPlayback` known (it means something for a tab's share only).
 */
function canShare(tab: boolean): boolean {
  try {
    if (typeof window === "undefined" || typeof navigator === "undefined") return false;
    const md = navigator.mediaDevices as Partial<MediaDevices> | undefined;
    if (typeof md?.getDisplayMedia !== "function" || typeof window.AudioContext !== "function") return false;
    if (!tab) return true;
    const known = md.getSupportedConstraints?.() as { suppressLocalAudioPlayback?: boolean } | undefined;
    return !!known?.suppressLocalAudioPlayback;
  } catch {
    return false;
  }
}
/** Why this browser cannot take a tab's sound, or the system's (a Korean sentence), or null when it can. */
export const tabAudioSupport = (): string | null => (canShare(true) ? null : NO_TAB_AUDIO);
export const systemAudioSupport = (): string | null => (canShare(false) ? null : NO_SYSTEM_AUDIO);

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
 * The chosen sources, opened: the microphone mode's raw stream (as today), or a share's capture. The first thing
 * awaited in the modes with a share is the share itself (review R8: the click's user activation). Fails with a
 * `CaptureError`, having closed whatever it opened. `signal` (#724): the start was left — what is open closes then,
 * and what comes later as it comes.
 */
export async function openSource(
  mode: SourceMode,
  env: Env = browserEnv(),
  signal?: AbortSignal,
): Promise<Source> {
  if (mode === "mic") {
    let mic: MediaStream;
    try {
      mic = await env.media.getUserMedia(MIC_CONSTRAINTS);
    } catch {
      throw new CaptureError("mic_denied");
    }
    if (!signal?.aborted) return mic;
    closeSource(mic);
    throw new CaptureError("cancelled");
  }
  return openCapture(mode, env, signal);
}

export async function openCapture(
  mode: ShareMode,
  env: Env = browserEnv(),
  signal?: AbortSignal,
): Promise<Capture> {
  let display: MediaStream;
  try {
    const asked = isSystem(mode) ? SYSTEM_CONSTRAINTS : DISPLAY_CONSTRAINTS;
    display = await env.media.getDisplayMedia(asked as unknown as DisplayMediaStreamOptions);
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
  if (signal?.aborted) return fail("cancelled");
  signal?.addEventListener("abort", close);
  // Lock L4: a browser tab with its sound only — #301: for the system's sound, a whole screen with it. Any other
  // surface, a share without sound — or without video, so no surface to tell — is refused; this attempt's tracks are
  // stopped and another choice may follow (review R8).
  let tab: MediaStreamTrack | undefined;
  try {
    const video = display.getVideoTracks()[0];
    const surface = (video?.getSettings() as (MediaTrackSettings & { displaySurface?: string }) | undefined)
      ?.displaySurface;
    tab = display.getAudioTracks()[0];
    if (surface !== (isSystem(mode) ? "monitor" : "browser") || !tab) return fail("no_tab_audio");
    // The video is never needed: stopped at once (stage ①: the sound goes on).
    for (const v of display.getVideoTracks()) stop(v);
  } catch (e) {
    if (e instanceof CaptureError) throw e;
    return fail("capture_failed");
  }
  if (hasMic(mode)) {
    try {
      mic = await env.media.getUserMedia(MIC_CONSTRAINTS);
    } catch {
      return fail("mic_denied");
    }
    // Left meanwhile: the rest is closed already, this microphone now.
    if (shut) {
      for (const t of mic.getTracks()) stop(t);
      return fail("cancelled");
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
    if (shut || c.state !== "running") return fail("capture_failed");
    signal?.removeEventListener("abort", close);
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
