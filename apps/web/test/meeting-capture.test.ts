import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  CaptureError,
  captureFailureText,
  DISPLAY_CONSTRAINTS,
  MIC_CONSTRAINTS,
  NO_SYSTEM_AUDIO,
  NO_TAB_AUDIO,
  openCapture,
  openSource,
  SYSTEM_CONSTRAINTS,
  systemAudioSupport,
  tabAudioSupport,
  type Capture,
} from "../src/meeting/capture.js";

/**
 * #277 stage ②: the sound sources — the support check (lock L3), the share accepted only as a tab with its sound (L4),
 * every failure closing what it opened (L7, review R8), the constraints each API gets (R10), the mix (L5) — the start
 * flow's ownership before the handover (R3, R4) and the panel's words (R7, R9). Fakes only: no browser, no device.
 */
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: <T>(sub: (cb: () => void) => () => void, read: () => T, server?: () => T) =>
      actual.useSyncExternalStore(sub, read, server ?? read),
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const track = (kind: string, settings: Record<string, unknown> = {}) => ({
  kind,
  readyState: "live",
  getSettings: () => settings,
  addEventListener() {},
  stop: vi.fn(),
});
const streamOf = (tracks: ReturnType<typeof track>[]) => ({
  getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
  getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  getTracks: () => tracks,
});

type Opt = {
  surface?: string;
  audio?: boolean;
  video?: boolean;
  display?: Error;
  mic?: Error;
  running?: boolean;
  throwIn?: "source";
  /** The sound every analyser reads (0: silence). */
  level?: number;
  /** What this browser says it knows of a track's constraints. */
  known?: Record<string, boolean>;
};
function env(o: Opt = {}) {
  const order: string[] = [];
  const video = track("video", { displaySurface: o.surface ?? "browser" });
  const tabAudio = track("audio");
  const display = streamOf([...(o.video === false ? [] : [video]), ...(o.audio === false ? [] : [tabAudio])]);
  const micTrack = track("audio");
  const mic = streamOf([micTrack]);
  const destTrack = track("audio");
  const dest = { stream: streamOf([destTrack]) };
  const contexts: FakeContext[] = [];
  const connections: [string, string][] = [];
  const gains: { value: number }[] = [];
  const node = (name: string) => ({
    name,
    connect: (to: { name: string }) => {
      connections.push([name, to.name]);
      return to;
    },
  });
  class FakeContext {
    state = "suspended";
    sources: unknown[] = [];
    close = vi.fn(async () => {});
    constructor() {
      contexts.push(this);
    }
    createMediaStreamDestination() {
      return { ...dest, ...node("dest") };
    }
    createMediaStreamSource(s: unknown) {
      if (o.throwIn === "source") throw new Error("no source");
      this.sources.push(s);
      return node(s === display ? "tab" : "mic");
    }
    createGain() {
      const g = { value: 0 };
      gains.push(g);
      return { gain: g, ...node(`gain${gains.length}`) };
    }
    createAnalyser() {
      return {
        fftSize: 0,
        ...node("analyser"),
        getFloatTimeDomainData: (b: Float32Array) => b.fill(o.level ?? 0.25),
      };
    }
    resume() {
      // Not allowed to start: the promise never settles.
      if (o.running === false) return new Promise<void>(() => {});
      this.state = "running";
      return Promise.resolve();
    }
  }
  const media = {
    getDisplayMedia: vi.fn(async (...args: unknown[]) => {
      void args;
      order.push("display");
      if (o.display) throw o.display;
      return display as unknown as MediaStream;
    }),
    getUserMedia: vi.fn(async (...args: unknown[]) => {
      void args;
      order.push("mic");
      if (o.mic) throw o.mic;
      return mic as unknown as MediaStream;
    }),
    getSupportedConstraints: () => o.known ?? {},
  };
  return {
    e: { media, AudioContext: FakeContext as unknown as typeof AudioContext, resumeMs: 10 },
    media,
    order,
    video,
    tabAudio,
    micTrack,
    destTrack,
    display,
    mic,
    contexts,
    connections,
    gains,
  };
}
/** How often each track was stopped and the context closed (review r1 P2: exactly once each, on every path). */
const stops = (f: ReturnType<typeof env>) => ({
  video: f.video.stop.mock.calls.length,
  tab: f.tabAudio.stop.mock.calls.length,
  mic: f.micTrack.stop.mock.calls.length,
  dest: f.destTrack.stop.mock.calls.length,
  ctx: f.contexts.map((c) => c.close.mock.calls.length),
});
const kindOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return "opened";
  } catch (e) {
    return e instanceof CaptureError ? e.kind : `other: ${String(e)}`;
  }
};

it("lock L3: tab sound only with a share of a tab's audio, suppressLocalAudioPlayback known and Web Audio", () => {
  // This test environment: no window, no devices.
  expect(tabAudioSupport()).toBe(NO_TAB_AUDIO);
  const devices = (o: { display?: boolean; suppress?: boolean }) => ({
    getUserMedia() {},
    ...(o.display ? { getDisplayMedia() {} } : {}),
    getSupportedConstraints: () => (o.suppress ? { suppressLocalAudioPlayback: true } : {}),
  });
  vi.stubGlobal("window", { AudioContext: class {} });
  vi.stubGlobal("navigator", { mediaDevices: devices({ display: false, suppress: true }) });
  expect(tabAudioSupport()).toBe(NO_TAB_AUDIO);
  vi.stubGlobal("navigator", { mediaDevices: devices({ display: true, suppress: false }) });
  expect(tabAudioSupport()).toBe(NO_TAB_AUDIO);
  vi.stubGlobal("navigator", { mediaDevices: devices({ display: true, suppress: true }) });
  expect(tabAudioSupport()).toBeNull();
  vi.stubGlobal("window", {});
  expect(tabAudioSupport()).toBe(NO_TAB_AUDIO);
});

it("lock L4: a window, a screen, a share without sound or without video is refused — this attempt's tracks all stopped", async () => {
  for (const o of [
    { surface: "window" },
    { surface: "monitor" },
    { audio: false },
    { video: false },
  ] as Opt[]) {
    const f = env(o);
    expect(await kindOf(openCapture("tab_mic", f.e))).toBe("no_tab_audio");
    for (const t of f.display.getTracks()) expect(t.stop).toHaveBeenCalledTimes(1);
    // Nothing else asked for, nothing made: another choice may follow.
    expect(f.media.getUserMedia).not.toHaveBeenCalled();
    expect(f.contexts).toHaveLength(0);
  }
});

it("review R8: a cancelled or refused share, another share failure, a refused microphone, a context that cannot start", async () => {
  let f = env({ display: new DOMException("no", "NotAllowedError") });
  expect(await kindOf(openCapture("tab", f.e))).toBe("cancelled");
  f = env({ display: new DOMException("no", "NotFoundError") });
  expect(await kindOf(openCapture("tab", f.e))).toBe("capture_failed");
  // The microphone refused after the share: the share's tracks stopped too, nothing made.
  f = env({ mic: new DOMException("no", "NotAllowedError") });
  expect(await kindOf(openCapture("tab_mic", f.e))).toBe("mic_denied");
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 0, dest: 0, ctx: [] });
  // The context never runs (no user activation left — the 3 s wait): every track once, the mix's destination too,
  // and the context closed (review r1 P2).
  f = env({ running: false });
  expect(await kindOf(openCapture("tab_mic", f.e))).toBe("capture_failed");
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 1, dest: 1, ctx: [1] });
  f = env({ running: false });
  expect(await kindOf(openCapture("tab", f.e))).toBe("capture_failed");
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 0, dest: 1, ctx: [1] });
  // The mix cannot be built (its destination already made).
  f = env({ throwIn: "source" });
  expect(await kindOf(openCapture("tab_mic", f.e))).toBe("capture_failed");
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 1, dest: 1, ctx: [1] });
});

it("tab + microphone: the share first, the video stopped at once, both sources mixed at 1.0; closed once", async () => {
  const f = env();
  const c = (await openCapture("tab_mic", f.e)) as Capture;
  // The share is the first thing asked for (review R8); each API gets its own processing (review R10).
  expect(f.order).toEqual(["display", "mic"]);
  expect(f.media.getDisplayMedia).toHaveBeenCalledWith(DISPLAY_CONSTRAINTS);
  expect(f.media.getDisplayMedia.mock.calls[0]![0]).toMatchObject({
    video: true,
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    selfBrowserSurface: "exclude",
    surfaceSwitching: "exclude",
  });
  expect(f.media.getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true } });
  expect(f.video.stop).toHaveBeenCalledTimes(1);
  expect(f.tabAudio.stop).not.toHaveBeenCalled();
  expect(f.micTrack.stop).not.toHaveBeenCalled();
  // One context; tab and microphone each through a gain of 1.0 into the one destination, each with its analyser.
  expect(f.contexts).toHaveLength(1);
  expect(f.contexts[0]!.sources).toEqual([f.display, f.mic]);
  expect(f.gains).toEqual([{ value: 1 }, { value: 1 }]);
  expect(f.connections).toEqual([
    ["tab", "gain1"],
    ["gain1", "dest"],
    ["gain1", "analyser"],
    ["mic", "gain2"],
    ["gain2", "dest"],
    ["gain2", "analyser"],
  ]);
  expect(c).toMatchObject({ mode: "tab_mic", tab: f.tabAudio, mic: f.micTrack });
  expect(c.stream.getTracks()).toEqual([f.destTrack]);
  expect(c.levels()).toEqual({ mic: 0.25, tab: 0.25 });
  c.close();
  c.close();
  // Every track once — the video stopped at the start is not stopped again — and the context closed once.
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 1, dest: 1, ctx: [1] });
  expect(c.levels()).toEqual({ mic: null, tab: null });
});

it("the tab alone: no microphone asked for, one source", async () => {
  const f = env();
  const c = await openCapture("tab", f.e);
  expect(f.order).toEqual(["display"]);
  expect(f.contexts[0]!.sources).toEqual([f.display]);
  expect(c.mic).toBeNull();
  expect(c.levels()).toEqual({ mic: null, tab: 0.25 });
  expect(stops(f)).toEqual({ video: 1, tab: 0, mic: 0, dest: 0, ctx: [0] });
  c.close();
  c.close();
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 0, dest: 1, ctx: [1] });
});

it("review R4/R10: the microphone mode is the raw stream, echo cancellation on, no share ever asked for", async () => {
  const f = env();
  const s = await openSource("mic", f.e);
  expect(s).toBe(f.mic);
  expect(f.media.getUserMedia).toHaveBeenCalledWith(MIC_CONSTRAINTS);
  expect(MIC_CONSTRAINTS).toEqual({ audio: { echoCancellation: true } });
  expect(f.media.getDisplayMedia).not.toHaveBeenCalled();
  expect(f.contexts).toHaveLength(0);
  const denied = env({ mic: new DOMException("no", "NotAllowedError") });
  expect(await kindOf(openSource("mic", denied.e))).toBe("mic_denied");
  expect(denied.media.getDisplayMedia).not.toHaveBeenCalled();
});

it("#301 T2: the share's request — the tab's as before; the system's the same but for the screen, its sound and this page's own left out", () => {
  expect(DISPLAY_CONSTRAINTS).toEqual({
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
  });
  expect(SYSTEM_CONSTRAINTS).toEqual({
    ...DISPLAY_CONSTRAINTS,
    video: { displaySurface: "monitor" },
    audio: { ...DISPLAY_CONSTRAINTS.audio, restrictOwnAudio: true },
    systemAudio: "include",
    monitorTypeSurfaces: "include",
  });
});

it("#301 T2, T4: the system's sound with the microphone or alone — the share first, the video stopped, mixed, closed once; where restrictOwnAudio is not known too", async () => {
  for (const known of [{ restrictOwnAudio: true }, {}] as Record<string, boolean>[]) {
    const f = env({ surface: "monitor", known });
    const c = await openCapture("system_mic", f.e);
    expect(f.order).toEqual(["display", "mic"]);
    expect(f.media.getDisplayMedia.mock.calls).toEqual([[SYSTEM_CONSTRAINTS]]);
    expect(f.media.getUserMedia).toHaveBeenCalledWith(MIC_CONSTRAINTS);
    expect(stops(f)).toEqual({ video: 1, tab: 0, mic: 0, dest: 0, ctx: [0] });
    expect(f.contexts).toHaveLength(1);
    expect(f.contexts[0]!.sources).toEqual([f.display, f.mic]);
    expect(f.gains).toEqual([{ value: 1 }, { value: 1 }]);
    expect(c).toMatchObject({ mode: "system_mic", tab: f.tabAudio, mic: f.micTrack });
    expect(c.levels()).toEqual({ mic: 0.25, tab: 0.25 });
    c.close();
    c.close();
    expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 1, dest: 1, ctx: [1] });
  }
  // Alone: no microphone asked for. A silent Mac (or no permission of macOS): taken, its level 0.
  const f = env({ surface: "monitor", level: 0 });
  const c = await openCapture("system", f.e);
  expect(f.order).toEqual(["display"]);
  expect(f.contexts[0]!.sources).toEqual([f.display]);
  expect(c.mic).toBeNull();
  expect(c.levels()).toEqual({ mic: null, tab: 0 });
  c.close();
  c.close();
  expect(stops(f)).toEqual({ video: 1, tab: 1, mic: 0, dest: 1, ctx: [1] });
});

it("#301 T3: the system's share refused or wrongly chosen, the microphone refused, the meeting not made — all closed once, nothing handed over, the mode's words, and the next try starts", async () => {
  const { startMeeting } = await import("../src/meeting/Meeting.js");
  const no = new DOMException("no", "NotAllowedError");
  const wrong = "전체 화면을 고르고 '시스템 오디오 공유'를 켜 주세요.";
  const cases: [string, Opt, string, Partial<ReturnType<typeof stops>>][] = [
    ["refused", { display: no }, "화면 및 시스템 오디오 녹음", { video: 0, tab: 0, mic: 0 }],
    ["a window", { surface: "window" }, wrong, { video: 1, tab: 1, mic: 0 }],
    ["a tab", { surface: "browser" }, wrong, { video: 1, tab: 1, mic: 0 }],
    ["no sound", { audio: false }, wrong, { video: 1, mic: 0 }],
    ["no video", { video: false }, wrong, { tab: 1, mic: 0 }],
    ["microphone refused", { mic: no }, "마이크를 쓸 수 없어요", { video: 1, tab: 1, mic: 0 }],
    [
      "cannot start",
      { running: false },
      "시스템 소리를 받을 수 없어요",
      { video: 1, tab: 1, mic: 1, dest: 1 },
    ],
  ];
  for (const [what, o, words, closed] of cases) {
    const f = env({ surface: "monitor", ...o });
    const make = vi.fn(async () => "made");
    const hand = vi.fn();
    const e = await startMeeting("system_mic", { open: (m) => openSource(m, f.e), make, hand }).then(
      () => null,
      (x: unknown) => x,
    );
    expect(e, what).toBeInstanceOf(CaptureError);
    const text = captureFailureText((e as CaptureError).kind, "system_mic");
    expect(text, what).toContain(words);
    expect(text, what).not.toContain("탭");
    expect(stops(f), what).toMatchObject(closed);
    expect([make.mock.calls.length, hand.mock.calls.length], what).toEqual([0, 0]);
  }
  // The meeting's creation refused: closed once, nothing handed over.
  const g = env({ surface: "monitor" });
  const hand = vi.fn();
  await expect(
    startMeeting("system_mic", {
      open: (m) => openSource(m, g.e),
      make: () => Promise.reject(new Error("create")),
      hand,
    }),
  ).rejects.toThrow("create");
  expect(stops(g)).toEqual({ video: 1, tab: 1, mic: 1, dest: 1, ctx: [1] });
  expect(hand).not.toHaveBeenCalled();
  // Tried again at once: it starts.
  const again = env({ surface: "monitor" });
  await startMeeting("system_mic", { open: (m) => openSource(m, again.e), make: async () => "made", hand });
  expect(hand).toHaveBeenCalledTimes(1);
  // The tab modes' words are as they were.
  expect(captureFailureText("cancelled", "tab")).toBe("회의 탭 공유를 받지 못했어요. 다시 시도해 주세요.");
  expect(captureFailureText("no_tab_audio", "tab_mic")).toBe(
    "회의 탭을 고르고 '탭 오디오 공유'를 켜 주세요.",
  );
  expect(captureFailureText("capture_failed", "tab")).toBe("회의 탭 소리를 받을 수 없어요.");
});

it("review R3: before the handover the start flow closes what it opened — settings or creation refused; after it, never", async () => {
  const { startMeeting } = await import("../src/meeting/Meeting.js");
  const capture = () => {
    const close = vi.fn();
    return { close, c: { mode: "tab", close, levels: () => ({ mic: null, tab: 0 }) } as unknown as Capture };
  };
  const mic = () => {
    const t = track("audio");
    return { t, s: streamOf([t]) as unknown as MediaStream };
  };
  // The settings refused (they are read inside `make`), then the meeting's creation refused.
  for (const why of ["settings", "create"]) {
    const a = capture();
    const hand = vi.fn();
    await expect(
      startMeeting("tab", {
        open: async () => a.c,
        make: async () => {
          throw new Error(why);
        },
        hand,
      }),
    ).rejects.toThrow(why);
    expect(a.close).toHaveBeenCalledTimes(1);
    expect(hand).not.toHaveBeenCalled();
    const m = mic();
    await expect(
      startMeeting("mic", {
        open: async () => m.s,
        make: async () => {
          throw new Error(why);
        },
        hand,
      }),
    ).rejects.toThrow(why);
    expect(m.t.stop).toHaveBeenCalledTimes(1);
  }
  // Opening failed: nothing is made.
  const make = vi.fn(async () => ({}));
  await expect(
    startMeeting("tab", {
      open: async () => {
        throw new CaptureError("cancelled");
      },
      make,
      hand: () => {},
    }),
  ).rejects.toBeInstanceOf(CaptureError);
  expect(make).not.toHaveBeenCalled();
  // Handed over: the recording's from now on — the flow does not close it.
  const b = capture();
  const hand = vi.fn();
  expect(await startMeeting("tab", { open: async () => b.c, make: async () => "made", hand })).toBe("made");
  expect(hand).toHaveBeenCalledWith(b.c, "made");
  expect(b.close).not.toHaveBeenCalled();
});

const state = { enabled: true, open: null, pieceSeconds: 30, maxSeconds: 7200 };
async function renderStart() {
  const { MeetingStart, MEETINGS_KEY } = await import("../src/meeting/Meeting.js");
  const client = new QueryClient();
  client.setQueryData(MEETINGS_KEY, state);
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(MeetingStart, { settings: async () => undefined }),
      ),
    ),
  );
}
const radio = (html: string, mode: string) =>
  html.match(new RegExp(`<input[^>]*data-testid="meeting-source-${mode}"[^>]*>`))?.[0] ?? "";

it("the start screen: three sources, the microphone chosen; the tab ones off where unsupported, with the reason", async () => {
  let html = await renderStart();
  expect(html).toContain("🎙️ 회의록 모드로 시작");
  expect(radio(html, "mic")).toContain('checked=""');
  expect(radio(html, "mic")).not.toContain("disabled");
  expect(radio(html, "tab_mic")).toContain('disabled=""');
  expect(radio(html, "tab")).toContain('disabled=""');
  expect(html).toContain(NO_TAB_AUDIO);
  expect(html).toContain("Chrome 탭 회의의 상대 목소리는 &#x27;회의 탭 + 마이크&#x27;로 받아요.");
  // Where the tab's sound can be taken: the tab choices on, with the earphones' and the participants' notices.
  vi.stubGlobal("window", { AudioContext: class {} });
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia() {},
      getDisplayMedia() {},
      getSupportedConstraints: () => ({ suppressLocalAudioPlayback: true }),
    },
  });
  html = await renderStart();
  expect(radio(html, "mic")).toContain('checked=""');
  expect(radio(html, "tab_mic")).not.toContain("disabled");
  expect(radio(html, "tab")).not.toContain("disabled");
  expect(html).not.toContain(NO_TAB_AUDIO);
  expect(html).toContain("이어폰을 쓰면 더 깨끗해요.");
  expect(html).toContain("다른 참석자의 목소리도 녹음돼요. 녹음 사실을 참석자에게 알려 주세요.");
});

it("#301 T1: five sources, the microphone chosen; each kind off with its own reason; the participants' and the earphones' notices always", async () => {
  const at = (o: { display?: boolean; suppress?: boolean }) => {
    vi.stubGlobal("window", { AudioContext: class {} });
    vi.stubGlobal("navigator", {
      mediaDevices: {
        getUserMedia() {},
        ...(o.display ? { getDisplayMedia() {} } : {}),
        getSupportedConstraints: () => (o.suppress ? { suppressLocalAudioPlayback: true } : {}),
      },
    });
  };
  const OWN = "알림, 다른 앱, 이 페이지의 소리도 녹음될 수 있어요.";
  for (const [o, tab, system] of [
    [{ display: true, suppress: true }, true, true],
    [{ display: true, suppress: false }, false, true],
    [{ display: false, suppress: false }, false, false],
  ] as const) {
    at(o);
    expect(tabAudioSupport()).toBe(tab ? null : NO_TAB_AUDIO);
    expect(systemAudioSupport()).toBe(system ? null : NO_SYSTEM_AUDIO);
    const html = await renderStart();
    expect(html.match(/type="radio"/g)).toHaveLength(5);
    expect(html.match(/checked=""/g)).toHaveLength(1);
    expect(radio(html, "mic")).toContain('checked=""');
    expect(radio(html, "mic")).not.toContain("disabled");
    for (const m of ["tab", "tab_mic"]) expect(radio(html, m).includes("disabled")).toBe(!tab);
    for (const m of ["system", "system_mic"]) expect(radio(html, m).includes("disabled")).toBe(!system);
    expect(html.includes(NO_TAB_AUDIO)).toBe(!tab);
    expect(html.includes(NO_SYSTEM_AUDIO)).toBe(!system);
    expect(html.includes(OWN)).toBe(system);
    expect(html).toContain("이어폰을 쓰면 더 깨끗해요.");
    expect(html).toContain("다른 참석자의 목소리도 녹음돼요. 녹음 사실을 참석자에게 알려 주세요.");
  }
  // Web Audio is needed for both.
  at({ display: true, suppress: true });
  vi.stubGlobal("window", {});
  expect([tabAudioSupport(), systemAudioSupport()]).toEqual([NO_TAB_AUDIO, NO_SYSTEM_AUDIO]);
});

it("review R9: the tab's end as accumulated minutes and two-digit seconds", async () => {
  const { mmss, tabLostText } = await import("../src/meeting/Meeting.js");
  expect([0, 999, 65_000, 3_599_000, 3_600_000, 7_265_000].map(mmss)).toEqual([
    "00:00",
    "00:00",
    "01:05",
    "59:59",
    "60:00",
    "121:05",
  ]);
  expect(tabLostText({ startedAt: 1000, tabLostAt: 1000 })).toBe("탭 소리 끊김(00:00)");
  expect(tabLostText({ startedAt: 1000, tabLostAt: 66_000 })).toBe("탭 소리 끊김(01:05)");
  expect(tabLostText({ startedAt: 0, tabLostAt: 3_600_000 })).toBe("탭 소리 끊김(60:00)");
  expect(tabLostText({ startedAt: 0, tabLostAt: null })).toBeNull();
  // #301: by its mode.
  expect(tabLostText({ startedAt: 0, tabLostAt: 65_000, source: "tab_mic" })).toBe("탭 소리 끊김(01:05)");
  expect(tabLostText({ startedAt: 0, tabLostAt: 65_000, source: "system_mic" })).toBe(
    "시스템 소리 끊김(01:05)",
  );
});

it("review R7: the page's own end words only for a finish that was taken; any failure's reason first", async () => {
  const { endText } = await import("../src/meeting/Meeting.js");
  const { WEB_END_TEXT, WEB_FAIL_TEXT } = await import("../src/meeting/recorder.js");
  const tabLost = WEB_END_TEXT.meeting_tab_lost!;
  const mine = (phase: string, endCode: string | null, source = "tab", stoppedAs: string | null = null) =>
    ({ phase, endCode, source, stoppedAs }) as never;
  const v = (status: string, errorCode: string | null = null) => ({ status, errorCode }) as never;
  // Taken: the words, while the server ends it and after.
  for (const s of ["finishing", "ended", "finalizing", "done"])
    expect(endText(mine("done", "meeting_tab_lost"), v(s))).toBe(tabLost);
  expect(endText(mine("done", "meeting_capture_failed"), v("ended"))).toBe(
    WEB_END_TEXT.meeting_capture_failed,
  );
  // Not yet taken: nothing.
  expect(endText(mine("finishing", "meeting_tab_lost"), v("recording"))).toBeNull();
  // The finish refused (the recorder says the sending failed — see meeting-recorder-tab.test.ts).
  expect(
    endText(
      mine("failed", "meeting_upload_failed", "tab", "meeting_upload_failed"),
      v("stopped", "meeting_upload_failed"),
    ),
  ).toContain("녹음 조각을 계속 보내지 못해");
  // Review r1 P2: another tab stopped the meeting first, so this tab's last upload or finish was refused — the
  // server's reason, not this tab's sending failure (the local and the server's codes differ).
  for (const source of ["tab", "tab_mic"]) {
    const refused = mine("failed", "meeting_upload_failed", source, "meeting_upload_failed");
    expect(endText(refused, v("stopped", "meeting_stopped_by_user"))).toContain("녹음을 중단했어요.");
    expect(endText(refused, v("stopped", "meeting_switched_off"))).toContain("관리자가 회의록 모드를 꺼서");
    // While the server's answer has not come yet: this tab's own reason.
    expect(endText(refused, v("recording"))).toContain("녹음 조각을 계속 보내지 못해");
  }
  // The microphone mode keeps its order (lock L2): its own code first, as before #277.
  expect(
    endText(
      mine("failed", "meeting_upload_failed", "mic", "meeting_upload_failed"),
      v("stopped", "meeting_stopped_by_user"),
    ),
  ).toContain("녹음 조각을 계속 보내지 못해");
  // Review r1 P3: the last data never came in a tab mode — the page's own words (no microphone named), while the
  // server shows the `mic_lost` stop this tab sent; any other server reason wins.
  const lastData = WEB_FAIL_TEXT.meeting_last_data_lost!;
  expect(lastData).not.toContain("마이크");
  const timedOut = mine("failed", "meeting_last_data_lost", "tab", "meeting_mic_lost");
  expect(endText(timedOut, v("recording"))).toBe(lastData);
  expect(endText(timedOut, v("stopped", "meeting_mic_lost"))).toBe(lastData);
  expect(endText(timedOut, v("stopped", "meeting_idle"))).toContain("녹음 조각이 한동안 오지 않아");
  expect(
    endText(mine("failed", "meeting_mic_lost", "mic", "meeting_mic_lost"), v("stopped", "meeting_mic_lost")),
  ).toContain("마이크 연결이 끊겨");
  // The server stopped it: its reason, never ours.
  expect(endText(mine("done", "meeting_tab_lost"), v("stopped", "meeting_idle"))).toContain(
    "녹음 조각이 한동안 오지 않아",
  );
  expect(endText(mine("done", "meeting_tab_lost"), v("stopped"))).toBeNull();
  // The minutes failed (stage ④): the minutes' words.
  expect(endText(mine("done", "meeting_tab_lost"), v("failed", "meeting_minutes_failed"))).toBe(
    "회의록을 만들지 못했어요. 받아쓴 내용은 남아 있어요.",
  );
  // The microphone mode as before: its own code first.
  expect(endText(mine("done", "meeting_mic_lost", "mic"), v("ended"))).toContain("마이크 연결이 끊겨");
  expect(endText(null, v("stopped", "meeting_idle"))).toContain("녹음 조각이 한동안 오지 않아");
});

it("#301 T6: the system's own end words once its finish was taken; the server's reason first, as in the tab modes", async () => {
  const { endText } = await import("../src/meeting/Meeting.js");
  const v = (status: string, errorCode: string | null = null) => ({ status, errorCode }) as never;
  const mine = (phase: string, endCode: string, source: string, stoppedAs: string | null = null) =>
    ({ phase, endCode, source, stoppedAs }) as never;
  const ended = mine("done", "meeting_system_lost", "system");
  for (const s of ["finishing", "ended", "finalizing", "done"])
    expect(endText(ended, v(s))).toBe("시스템 소리 공유가 끝나 녹음을 마쳤어요. 받아쓴 내용은 남아 있어요.");
  expect(endText(mine("finishing", "meeting_system_lost", "system"), v("recording"))).toBeNull();
  expect(endText(ended, v("stopped", "meeting_idle"))).toContain("녹음 조각이 한동안 오지 않아");
  for (const source of ["system", "system_mic"]) {
    const refused = mine("failed", "meeting_upload_failed", source, "meeting_upload_failed");
    expect(endText(refused, v("stopped", "meeting_stopped_by_user"))).toContain("녹음을 중단했어요.");
    expect(endText(refused, v("stopped", "meeting_upload_failed"))).toContain("계속 보내지 못해");
  }
});

it("the panel: tab + microphone without the microphone mode's one bar; the tab's end noted — and still shown once it is over", async () => {
  const { recorder } = await import("../src/meeting/recorder.js");
  const { MeetingPanel } = await import("../src/meeting/Meeting.js");
  const { meetingsApi } = await import("../src/api.js");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["fixture"]) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.spyOn(meetingsApi, "upload").mockResolvedValue({} as never);
  vi.spyOn(meetingsApi, "finish").mockResolvedValue({} as never);
  const listeners: (() => void)[] = [];
  const tab = {
    readyState: "live",
    addEventListener: (_: string, fn: () => void) => listeners.push(fn),
    stop() {},
  };
  const mix = { stop() {} };
  const cap = {
    mode: "tab_mic",
    stream: { getAudioTracks: () => [mix], getTracks: () => [mix] },
    mic: { readyState: "live", addEventListener() {}, stop() {} },
    tab,
    levels: () => ({ mic: 0.1, tab: 0.2 }),
    close() {},
  } as unknown as Capture;
  const render = (status: string) => {
    const client = new QueryClient();
    client.setQueryData(["meeting", "pt"], {
      conversationId: "pt",
      status,
      startedAt: 0,
      endedAt: null,
      recordingEndedAt: null,
      recordedSeconds: 65,
      version: 0,
      pieces: { received: 0, done: 0, failed: 0, missing: 0, pending: 0, waiting: 0 },
      transcribedUntilMs: 0,
      expectedLastSeq: null,
      errorCode: null,
    });
    return renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(QueryClientProvider, { client }, createElement(MeetingPanel, { conversationId: "pt" })),
      ),
    );
  };
  vi.setSystemTime(0);
  recorder.begin(cap, { conversationId: "pt", session: "s", pieceSeconds: 30, maxSeconds: 7200 });
  // The tab modes' two bars are read once mounted (the e2e sees them); never the microphone mode's one bar.
  let html = render("recording");
  expect(html).not.toContain('data-testid="meeting-level"');
  expect(html).not.toContain("meeting-tab-lost");
  await vi.advanceTimersByTimeAsync(65_000);
  tab.readyState = "ended";
  for (const fn of listeners) fn();
  html = render("recording");
  expect(html).toMatch(/data-testid="meeting-tab-lost">탭 소리 끊김\(01:05\)</);
  expect(html).toContain("회의 종료");
  const done = recorder.finish();
  await vi.runAllTimersAsync();
  await done;
  expect(recorder.snapshot()!.phase).toBe("done");
  for (const status of ["ended", "finalizing", "done"])
    expect(render(status)).toMatch(/data-testid="meeting-tab-lost">탭 소리 끊김\(01:05\)</);
});
