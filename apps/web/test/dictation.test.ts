import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_HEADER, CSRF_HEADER } from "@agentlee/shared";
import { ApiError, dictationApi, setAccountMismatchHandler, setUnauthenticatedHandler } from "../src/api.js";
import { appendSaid, Dictation, DICTATION_TEXT } from "../src/chat/dictation.js";
import { CAPTURE_FAILURE_TEXT } from "../src/meeting/capture.js";
import { fakeMic } from "./helpers/fake-mic.js";

/** Speech into the composer (#477), the page's side: the words' place, the recorder's states, its own requests. */

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("T1: the words go after what the composer holds (#477, C1)", () => {
  it.each([
    ["", "안녕", "안녕"],
    ["내일", "날씨", "내일 날씨"],
    ["내일 ", "날씨", "내일 날씨"],
    ["첫 줄\n", "둘째", "첫 줄\n둘째"],
    ["  들여 쓴 글\t", "뒤", "  들여 쓴 글\t뒤"],
    ["전각 공백\u3000", "뒤", "전각 공백\u3000뒤"],
    ["끝이 마침표.", "그리고", "끝이 마침표. 그리고"],
  ])("%j + %j", (text, said, all) => {
    expect(appendSaid(text, said)).toBe(all);
    expect(appendSaid(text, said).startsWith(text)).toBe(true);
  });
});

type Sent = {
  sound: Blob;
  account: string | undefined;
  signal: AbortSignal;
  ok: (s: string) => void;
  no: (e: unknown) => void;
};

function setup() {
  vi.useFakeTimers();
  const mic = fakeMic();
  const sent: Sent[] = [];
  const typed: string[] = [];
  let locked = false;
  const voice = new Dictation({
    send: (sound, account, signal) =>
      new Promise((ok, no) => void sent.push({ sound, account, signal, ok, no })),
    put: (said) => {
      // C2: the composer is still held when the words come in.
      expect(voice.busy()).toBe(true);
      typed.push(said);
    },
    locked: () => locked,
  });
  const turn = () => vi.advanceTimersByTimeAsync(0);
  const at = {
    asking: async () => voice.start("me"),
    listening: async () => {
      await at.asking();
      mic.asked.at(-1)!.grant();
      await turn();
      await vi.advanceTimersByTimeAsync(1000);
    },
    closing: async () => {
      await at.listening();
      voice.finish();
    },
    writing: async () => {
      await at.closing();
      mic.recorder().deliver();
      await turn();
    },
  };
  /** Ended without words: the microphone closed, nothing typed, free again, and nothing of it ever comes later. */
  const dropped = async (note: string | null) => {
    expect(voice.snapshot()).toMatchObject({ phase: "idle", held: false });
    expect(voice.snapshot().note?.text ?? null).toBe(note);
    expect(voice.busy()).toBe(false);
    expect(mic.closed()).toBe(true);
    for (const s of sent) s.ok("늦은 답");
    for (const a of mic.asked) a.grant();
    if (mic.recorder()) mic.recorder().deliver("늦은 데이터");
    const count = sent.length;
    await vi.advanceTimersByTimeAsync(200_000);
    expect(typed).toEqual([]);
    expect(sent).toHaveLength(count);
    expect(mic.closed()).toBe(true);
    expect(voice.snapshot().phase).toBe("idle");
    expect(voice.snapshot().note?.text ?? null).toBe(note);
  };
  return { voice, mic, sent, typed, at, turn, dropped, lock: () => (locked = true) };
}
const STAGES = ["asking", "listening", "closing", "writing"] as const;

describe("T3: the recorder's states (#477)", () => {
  it("click → permission → listening → 끝내기 → the words, then free; the microphone closed from 끝내기 on", async () => {
    const t = setup();
    const phases: string[] = [];
    t.voice.subscribe(() => phases.push(t.voice.snapshot().phase));
    t.voice.start("me");
    expect(t.voice.busy()).toBe(true);
    t.voice.start("me");
    expect(t.mic.getUserMedia).toHaveBeenCalledTimes(1);
    const track = t.mic.asked[0]!.grant();
    await t.turn();
    expect(track.stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    t.voice.finish();
    expect(track.stopped).toBe(true);
    t.mic.recorder().deliver();
    await t.turn();
    expect(t.sent).toHaveLength(1);
    expect([t.sent[0]!.account, await t.sent[0]!.sound.text(), t.sent[0]!.sound.type]).toEqual([
      "me",
      "sound",
      "audio/webm",
    ]);
    t.sent[0]!.ok("내일 날씨");
    await t.turn();
    expect(t.typed).toEqual(["내일 날씨"]);
    expect(t.voice.busy()).toBe(false);
    expect(t.voice.snapshot().note).toEqual({ text: DICTATION_TEXT.done, error: false });
    expect(phases).toEqual(["asking", "listening", "closing", "writing", "idle"]);
    t.voice.forget();
    expect(t.voice.snapshot().note).toBeNull();
  });

  it.each(STAGES)("%s: 취소 — closed, nothing said, nothing late comes in", async (stage) => {
    const t = setup();
    await t.at[stage]();
    expect(t.voice.snapshot().phase).toBe(stage);
    t.voice.cancel();
    expect(t.sent.every((s) => s.signal.aborted)).toBe(true);
    await t.dropped(null);
  });

  it("asking: refused — said; never answered — it waits, and can be cancelled", async () => {
    const t = setup();
    await t.at.asking();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(t.voice.snapshot().phase).toBe("asking");
    t.mic.asked[0]!.deny();
    await t.turn();
    await t.dropped(CAPTURE_FAILURE_TEXT.mic_denied);
  });

  it("asking: given up on, then allowed — closed at once, never recorded", async () => {
    const t = setup();
    await t.at.asking();
    t.voice.cancel();
    const track = t.mic.asked[0]!.grant();
    await t.turn();
    expect(track.stopped).toBe(true);
    expect(t.mic.recorder()).toBeUndefined();
  });

  it("listening: the microphone goes (its track, or the recorder itself) — said, nothing sent", async () => {
    for (const how of ["track", "recorder", "error"] as const) {
      const t = setup();
      await t.at.listening();
      if (how === "track") t.mic.tracks[0]!.dispatchEvent(new Event("ended"));
      else if (how === "error") t.mic.recorder().onerror!();
      else t.mic.recorder().deliver();
      expect(t.sent).toEqual([]);
      await t.dropped(DICTATION_TEXT.lost);
    }
  });

  it("listening: the microphone is silenced (`mute`, a call) — said at once, nothing sent", async () => {
    const t = setup();
    await t.at.listening();
    t.mic.tracks[0]!.dispatchEvent(new Event("mute"));
    expect(t.sent).toEqual([]);
    await t.dropped(DICTATION_TEXT.lost);
  });

  it.each(["closing", "writing"] as const)(
    "%s: a `mute` of the microphone it closed itself changes nothing — the words come in",
    async (stage) => {
      const t = setup();
      await t.at[stage]();
      t.mic.tracks[0]!.dispatchEvent(new Event("mute"));
      expect(t.voice.snapshot().phase).toBe(stage);
      if (stage === "closing") t.mic.recorder().deliver();
      await t.turn();
      t.sent[0]!.ok("내일 날씨");
      await t.turn();
      expect(t.typed).toEqual(["내일 날씨"]);
    },
  );

  it("listening: no recorder can be made — said, the microphone closed", async () => {
    const t = setup();
    vi.stubGlobal(
      "MediaRecorder",
      class {
        constructor() {
          throw new Error("no");
        }
      },
    );
    await t.at.listening();
    await t.dropped(DICTATION_TEXT.lost);
  });

  it("closing: under half a second is not sent; half a second is", async () => {
    for (const [ms, sent] of [
      [499, 0],
      [500, 1],
    ] as const) {
      const t = setup();
      await t.at.asking();
      t.mic.asked[0]!.grant();
      await t.turn();
      await vi.advanceTimersByTimeAsync(ms);
      t.voice.finish();
      t.mic.recorder().deliver();
      await t.turn();
      expect(t.sent).toHaveLength(sent);
      if (!sent) await t.dropped(DICTATION_TEXT.short);
    }
  });

  it("closing: an error, no data, or none within 3 s — said, nothing sent", async () => {
    for (const how of ["error", "empty", "never"] as const) {
      const t = setup();
      await t.at.closing();
      if (how === "error") t.mic.recorder().onerror!();
      else if (how === "empty") t.mic.recorder().deliver("");
      else {
        await vi.advanceTimersByTimeAsync(2999);
        expect(t.voice.snapshot().phase).toBe("closing");
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(t.sent).toEqual([]);
      await t.dropped(DICTATION_TEXT.failed);
    }
  });

  it("two minutes end it as 끝내기 does, and it is said", async () => {
    const t = setup();
    await t.at.listening();
    await vi.advanceTimersByTimeAsync(118_999);
    expect(t.voice.snapshot().phase).toBe("listening");
    await vi.advanceTimersByTimeAsync(1);
    expect(t.voice.snapshot().phase).toBe("closing");
    t.mic.recorder().deliver();
    await t.turn();
    t.sent[0]!.ok("긴 말");
    await t.turn();
    expect(t.typed).toEqual(["긴 말"]);
    expect(t.voice.snapshot().note!.text).toBe(`${DICTATION_TEXT.capped} ${DICTATION_TEXT.done}`);
  });

  it.each([
    [new ApiError(409, "dictation_busy"), DICTATION_TEXT.busy],
    [new ApiError(403, "dictation_not_allowed"), DICTATION_TEXT.denied],
    [new ApiError(500, "dictation_failed"), DICTATION_TEXT.failed],
    [new TypeError("Failed to fetch"), DICTATION_TEXT.failed],
  ])("writing: refused (%s) — said", async (e, text) => {
    const t = setup();
    await t.at.writing();
    t.sent[0]!.no(e);
    await t.turn();
    await t.dropped(text);
  });

  it("writing: nothing was said; no answer in 70 s — said, the request given up on", async () => {
    const t = setup();
    await t.at.writing();
    t.sent[0]!.ok("");
    await t.turn();
    await t.dropped(DICTATION_TEXT.silent);
    const u = setup();
    await u.at.writing();
    await vi.advanceTimersByTimeAsync(69_999);
    expect(u.voice.snapshot().phase).toBe("writing");
    await vi.advanceTimersByTimeAsync(1);
    expect(u.sent[0]!.signal.aborted).toBe(true);
    await u.dropped(DICTATION_TEXT.failed);
  });

  it("an earlier one's late answer never comes into a later one", async () => {
    const t = setup();
    await t.at.writing();
    t.voice.cancel();
    await t.at.writing();
    t.sent[0]!.ok("옛 답");
    await t.turn();
    expect(t.typed).toEqual([]);
    expect(t.voice.snapshot().phase).toBe("writing");
    t.sent[1]!.ok("새 답");
    await t.turn();
    expect(t.typed).toEqual(["새 답"]);
  });

  it("T4: locked right before the words would come in: they do not", async () => {
    const t = setup();
    await t.at.writing();
    t.lock();
    t.sent[0]!.ok("내일 날씨");
    await t.turn();
    await t.dropped(null);
  });

  it("asked to send meanwhile: refused and said, until it ends", async () => {
    const t = setup();
    expect(t.voice.refuses()).toBe(false);
    await t.at.listening();
    expect([t.voice.refuses(), t.voice.snapshot().held]).toEqual([true, true]);
    t.voice.cancel();
    expect([t.voice.refuses(), t.voice.snapshot().held]).toEqual([false, false]);
  });
});

describe("T13: its own requests — no reload, no look at the outer login (#477, C3, C4)", () => {
  const reload = vi.fn();
  const login = vi.fn();
  const mismatch = vi.fn();
  beforeEach(() => {
    for (const f of [reload, login, mismatch]) f.mockClear();
    vi.stubGlobal("window", { location: { reload } });
    setUnauthenticatedHandler(login);
    setAccountMismatchHandler(mismatch);
  });
  const json = (status: number, body: unknown) => Response.json(body, { status });
  const html = (status: number) =>
    new Response("<html>login</html>", { status, headers: { "content-type": "text/html" } });
  const write = () => dictationApi.write(new Blob(["sound"]), "me", new AbortController().signal);

  it("the request: a WebM body, the account it was recorded under, and no redirect followed", async () => {
    const fetched = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
      json(200, { text: "내일 날씨" }),
    );
    vi.stubGlobal("fetch", fetched);
    expect(await write()).toBe("내일 날씨");
    const [url, init] = fetched.mock.calls[0]!;
    expect([url, init.method, init.redirect]).toEqual(["/api/dictation", "POST", "error"]);
    expect(init.headers).toMatchObject({
      [ACCOUNT_HEADER]: "me",
      [CSRF_HEADER]: "1",
      "Content-Type": "audio/webm",
    });
    fetched.mockResolvedValueOnce(json(200, { available: true }));
    expect(await dictationApi.available()).toBe(true);
    expect(fetched.mock.calls[1]![1].redirect).toBe("error");
  });

  it.each([
    ["an Access page, 401", () => html(401), "unknown"],
    ["an Access page, 403", () => html(403), "unknown"],
    ["a login page as a success", () => html(200), "unknown"],
    ["access_denied", () => json(403, { error: "access_denied" }), "access_denied"],
    ["gate_required", () => json(401, { error: "gate_required" }), "gate_required"],
    ["access_not_configured", () => json(403, { error: "access_not_configured" }), "access_not_configured"],
    ["sent on to another address", () => Promise.reject(new TypeError("redirect")), null],
    ["no connection", () => Promise.reject(new TypeError("Failed to fetch")), null],
  ])("%s: only an error — GET and POST", async (_name, answer, code) => {
    const fetched = vi.fn(async () => answer());
    vi.stubGlobal("fetch", fetched);
    for (const ask of [write, dictationApi.available]) {
      const e = await ask().then(
        () => null,
        (x: unknown) => x,
      );
      expect(e).toBeInstanceOf(code === null ? TypeError : ApiError);
      if (code !== null) expect((e as ApiError).code).toBe(code);
    }
    await new Promise((r) => setTimeout(r, 0));
    // Its own two requests, and nothing after them (`/api/health`).
    expect(fetched).toHaveBeenCalledTimes(2);
    for (const f of [reload, login, mismatch]) expect(f).not.toHaveBeenCalled();
  });

  it("another account's session locks this one's screens; a signed-out one reads the login again", async () => {
    vi.stubGlobal("fetch", async () => json(409, { error: "account_mismatch" }));
    await expect(write()).rejects.toMatchObject({ code: "account_mismatch" });
    expect(mismatch).toHaveBeenCalledWith("me");
    expect(login).toHaveBeenCalledTimes(1);
    vi.stubGlobal("fetch", async () => json(401, { error: "unauthenticated" }));
    await expect(write()).rejects.toMatchObject({ code: "unauthenticated" });
    expect(login).toHaveBeenCalledTimes(2);
    expect(mismatch).toHaveBeenCalledTimes(1);
    expect(reload).not.toHaveBeenCalled();
  });
});
