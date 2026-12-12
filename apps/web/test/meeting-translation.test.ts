import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  MEETING_TRANSLATION_HALTED,
  MEETING_TRANSLATION_NOTICE,
  MeetingStreamEvent,
  meetingLines,
  meetingLineText,
  type ChatSettings,
  type MeetingTranscript,
} from "@agentlee/shared";
import {
  followKey,
  MeetingPanel,
  nextTranslationRead,
  shownTranscript,
  TRANSLATION_SOURCE,
  translationReadKey,
  translationSourceReducer,
  MeetingStart,
  MEETINGS_KEY,
  translationAccessKey,
  startTranslationReason,
  translationText,
} from "../src/meeting/Meeting.js";

/**
 * 회의록 모드 실시간 번역 on screen (#287): the start screen's '원문 언어' and '번역' (off where it cannot run, with why,
 * and the notice where it can), the panel's target while it records, '번역 숨기기', and each line's translation under
 * the original — muted, 번역 중 / 번역 실패 — never in what the model reads.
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
  vi.unstubAllGlobals();
});

const VIEW = {
  conversationId: "m",
  status: "recording",
  startedAt: 0,
  endedAt: null,
  recordedSeconds: 60,
  expectedLastSeq: null,
  pieces: { received: 2, done: 2, failed: 0, missing: 0, pending: 0, waiting: 0 },
  transcribedUntilMs: 60_000,
  version: 3,
  errorCode: null,
  translation: { sourceLang: "ko", targetLang: "en", available: true, reason: null, active: true },
};

const TRANSCRIPT: MeetingTranscript = {
  version: 3,
  liveTail: [],
  pieces: [
    {
      seq: 1,
      status: "done",
      errorCode: null,
      segments: [
        {
          startMs: 0,
          endMs: 1000,
          text: "안녕하세요",
          speaker: 0,
          translation: { lang: "en", text: "[en] 안녕하세요" },
        },
        {
          startMs: 1000,
          endMs: 2000,
          text: "둘째 줄",
          speaker: 1,
          translation: { lang: "en", state: "pending" },
        },
        {
          startMs: 2000,
          endMs: 3000,
          text: "셋째 줄",
          speaker: 1,
          translation: { lang: "en", state: "failed" },
        },
        { startMs: 3000, endMs: 4000, text: "넷째 줄", speaker: null },
      ],
    },
  ],
};

/**
 * The panel rendered (no effect runs). `pushed` (default): its transcript also came as this panel's subscription's
 * snapshot (its translation source); false: only the shared cache holds it — from before the panel opened (PR #289
 * r10, r11).
 */
function panel(view: Record<string, unknown>, transcript: MeetingTranscript = TRANSCRIPT, pushed = true) {
  const client = new QueryClient();
  client.setQueryData(["meeting", "m"], { ...VIEW, ...view });
  client.setQueryData(["meeting-transcript", "m"], transcript);
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(MeetingPanel, {
          conversationId: "m",
          ...(pushed ? { translationSeed: transcript } : {}),
        }),
      ),
    ),
  );
}

function startScreen(
  state: Record<string, unknown>,
  runtime?: "claude-code" | "codex",
  choice?: {
    selection: ChatSettings;
    access?: { available: boolean; reason: string | null };
    failed?: boolean;
  },
  checking = false,
) {
  const client = new QueryClient();
  if (choice?.access) client.setQueryData(translationAccessKey(choice.selection), choice.access);
  if (choice?.failed)
    client.setQueryDefaults(translationAccessKey(choice.selection), { retryOnMount: false });
  if (choice?.failed)
    client
      .getQueryCache()
      .build(client, { queryKey: translationAccessKey(choice.selection) })
      .setState({ status: "error", error: new Error("network"), fetchStatus: "idle" });
  client.setQueryData(MEETINGS_KEY, {
    enabled: true,
    reason: null,
    pieceSeconds: 30,
    maxSeconds: 7200,
    open: null,
    ...state,
  });
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(MeetingStart, {
          settings: async () => undefined,
          runtime,
          ...(choice ? { selection: choice.selection } : {}),
          ...(checking ? { checking } : {}),
        }),
      ),
    ),
  );
}

const between = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`data-testid="${id}"[^>]*>([^<]*)<`, "g"))].map((m) => m[1]);

it("each line keeps its original; its translation is under it, muted — 번역 중 / 번역 실패 as words", () => {
  const html = panel({});
  expect(between(html, "meeting-translation")).toEqual(["[en] 안녕하세요", "번역 중", "번역 실패"]);
  expect(html).toContain('lang="en"');
  expect(html).toContain('data-state="pending"');
  expect(html).toContain('data-state="failed"');
  // The original words are untouched.
  expect(between(html, "meeting-line-text")).toEqual(["안녕하세요", "둘째 줄", "셋째 줄", "넷째 줄"]);
});

it("while it records: the target (with 끔) and '번역 숨기기'; the note says a change applies from the next line", () => {
  const html = panel({});
  expect(html).toContain('data-testid="meeting-translation-target"');
  expect(html).toMatch(/<option value="en" selected="">영어<\/option>/);
  expect(html).toContain('<option value="">끔</option>');
  expect(between(html, "meeting-translation-hide")).toEqual(["번역 숨기기"]);
  expect(between(html, "meeting-translation-note")).toEqual(["원문 한국어 · 바꾸면 다음 줄부터 적용돼요"]);
});

it("translation not available: the choice off with why; done: no choice, the toggle stays while lines have one", () => {
  const off = panel(
    {
      translation: {
        sourceLang: "ko",
        targetLang: null,
        available: false,
        reason: "meeting_translation_model",
        active: false,
      },
    },
    { version: 0, liveTail: [], pieces: [] },
  );
  expect(off).toMatch(
    /data-testid="meeting-translation-target"[^>]*disabled=""|disabled=""[^>]*data-testid="meeting-translation-target"/,
  );
  expect(between(off, "meeting-translation-unavailable")).toEqual([
    "이 계정은 Claude Haiku 5.5를 쓸 수 없어 번역을 켤 수 없어요.",
  ]);
  const done = panel({ status: "done" });
  expect(done).not.toContain('data-testid="meeting-translation-target"');
  expect(between(done, "meeting-translation-hide")).toEqual(["번역 숨기기"]);
});

it("'번역 숨기기' is this browser's own choice: hidden, the toggle says 번역 보이기; a storage that throws is ignored", () => {
  const store = new Map<string, string>([["agentlee.meeting.hideTranslation", "1"]]);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
    removeItem: (k: string) => store.delete(k),
  });
  const hidden = panel({});
  expect(between(hidden, "meeting-translation")).toEqual([]);
  expect(between(hidden, "meeting-translation-hide")).toEqual(["번역 보이기"]);
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("blocked");
    },
  });
  expect(between(panel({}), "meeting-translation")).toHaveLength(3);
});

it("the start screen: 원문 언어 and 번역 (끔 first), the notice where it can run", () => {
  const html = startScreen({ translation: { available: true, reason: null } }, "claude-code");
  expect(html).toContain('data-testid="meeting-source-lang"');
  for (const l of ["한국어", "영어", "일본어", "중국어", "자동 감지"])
    expect(html).toContain(`>${l}</option>`);
  expect(html).toMatch(/data-testid="meeting-target-lang"><option value="" selected="">끔<\/option>/);
  expect(between(html, "meeting-translation-notice")).toEqual([MEETING_TRANSLATION_NOTICE]);
  expect(MEETING_TRANSLATION_NOTICE).toContain("지금 선택된 Claude 연결로 전송돼요");
});

it("the start screen: off with why — a Codex chip, Haiku not allowed, a server that does not say", () => {
  const codex = startScreen({ translation: { available: true, reason: null } }, "codex");
  expect(codex).toMatch(
    /disabled=""[^>]*data-testid="meeting-target-lang"|data-testid="meeting-target-lang"[^>]*disabled=""/,
  );
  expect(between(codex, "meeting-translation-reason")).toEqual([
    "번역은 Claude 런타임으로 진행하는 회의에서만 쓸 수 있어요.",
  ]);
  const model = startScreen({ translation: { available: false, reason: "meeting_translation_model" } });
  expect(between(model, "meeting-translation-reason")).toEqual([
    "이 계정은 Claude Haiku 5.5를 쓸 수 없어 번역을 켤 수 없어요.",
  ]);
  expect(startTranslationReason("claude-code", undefined)).toBe("meeting_translation_unavailable");
  expect(startTranslationReason(null, { available: true, reason: null })).toBeNull();
});

it("the shared line keeps its translation for the page; what the model reads never has it", () => {
  const parsed = MeetingStreamEvent.safeParse({ view: VIEW, transcript: TRANSCRIPT });
  expect(parsed.success).toBe(true);
  const lines = meetingLines(TRANSCRIPT);
  expect(lines[0]).toMatchObject({ kind: "speech", translation: { lang: "en", text: "[en] 안녕하세요" } });
  expect(lines.map(meetingLineText).join("\n")).not.toContain("[en]");
  expect(translationText({ lang: "ja", state: "pending" })).toBe("번역 중");
  // A translation coming under a line is a change the list follows.
  const before = followKey(
    meetingLines({ ...TRANSCRIPT, pieces: [{ ...TRANSCRIPT.pieces[0]!, segments: [] }] }),
  );
  expect(followKey(lines)).not.toBe(before);
  const pending = meetingLines({
    ...TRANSCRIPT,
    pieces: [
      {
        ...TRANSCRIPT.pieces[0]!,
        segments: TRANSCRIPT.pieces[0]!.segments.map((s) => ({
          ...s,
          translation: { lang: "en" as const, state: "pending" as const },
        })),
      },
    ],
  });
  expect(followKey(lines)).not.toBe(followKey(pending));
});

it("PR #289 r2: the start screen follows the chip's own choice (its connection's limit), not the account's default", () => {
  const shared: ChatSettings = { runtime: "claude-code", model: "fake-large", effort: null, useShared: true };
  const personal: ChatSettings = { ...shared, useShared: false };
  const limited = { available: false, reason: "meeting_translation_limited" };
  // The account's default says limited; the chip's 공용으로 쓰기 choice is free — offered.
  const html = startScreen({ translation: limited }, "claude-code", {
    selection: shared,
    access: { available: true, reason: null },
  });
  expect(between(html, "meeting-translation-notice")).toEqual([MEETING_TRANSLATION_NOTICE]);
  const off = startScreen({ translation: { available: true, reason: null } }, "claude-code", {
    selection: personal,
    access: limited,
  });
  expect(between(off, "meeting-translation-reason")).toEqual([
    "Claude Haiku 5.5 사용 한도에 도달했어요. 한도가 풀리면 다시 번역해요.",
  ]);
  expect(translationAccessKey(shared)).not.toEqual(translationAccessKey(personal));
});

it("PR #289 r2 (P3): the panel says the transcript is sent wherever translation can be turned on", () => {
  const on = panel({
    translation: { sourceLang: "ko", targetLang: null, available: true, reason: null, active: false },
  });
  expect(between(on, "meeting-translation-panel-notice")).toEqual([MEETING_TRANSLATION_NOTICE]);
  const cannot = panel({
    translation: {
      sourceLang: "ko",
      targetLang: null,
      available: false,
      reason: "meeting_translation_model",
      active: false,
    },
  });
  expect(cannot).not.toContain("meeting-translation-panel-notice");
  expect(panel({ status: "done" })).not.toContain("meeting-translation-panel-notice");
});

it("PR #289 RA9: the chip's choice not answered yet — 확인 중; its asking failed — 확인 실패; never the default's answer", () => {
  const shared: ChatSettings = { runtime: "claude-code", model: "fake-large", effort: null, useShared: true };
  const free = { translation: { available: true, reason: null } };
  const checking = startScreen(free, "claude-code", { selection: shared });
  expect(between(checking, "meeting-translation-reason")).toEqual([
    "이 선택으로 번역할 수 있는지 확인하는 중이에요.",
  ]);
  expect(checking).toMatch(
    /disabled=""[^>]*data-testid="meeting-target-lang"|data-testid="meeting-target-lang"[^>]*disabled=""/,
  );
  const failed = startScreen(free, "claude-code", { selection: shared, failed: true });
  expect(between(failed, "meeting-translation-reason")).toEqual([
    "이 선택으로 번역할 수 있는지 확인하지 못했어요. 잠시 뒤 다시 시도해 주세요.",
  ]);
});

it("#312: a runtime picked before the defaults, still being computed — 확인 중, never the defaults' answer", () => {
  // The defaults are Codex: the account's own answer says translation is Claude's only.
  const codexDefaults = { translation: { available: false, reason: "meeting_translation_runtime" } };
  const claudePick = startScreen(codexDefaults, "claude-code", undefined, true);
  expect(between(claudePick, "meeting-translation-reason")).toEqual([
    "이 선택으로 번역할 수 있는지 확인하는 중이에요.",
  ]);
  expect(claudePick).toMatch(
    /disabled=""[^>]*data-testid="meeting-target-lang"|data-testid="meeting-target-lang"[^>]*disabled=""/,
  );
  // Without it, the Claude chip would stand beside the defaults' answer.
  expect(between(startScreen(codexDefaults, "claude-code"), "meeting-translation-reason")).toEqual([
    "번역은 Claude 런타임으로 진행하는 회의에서만 쓸 수 있어요.",
  ]);
  // A Codex pick says why at once: translation is Claude's only, whatever is computed.
  expect(
    between(
      startScreen({ translation: { available: true, reason: null } }, "codex", undefined, true),
      "meeting-translation-reason",
    ),
  ).toEqual(["번역은 Claude 런타임으로 진행하는 회의에서만 쓸 수 있어요."]);
});

it("PR #289 RC1 (was RB5's 다시 켜기): halted is for good — its reason and 새 회의에서, no button, the choice off", () => {
  for (const [code, text] of [
    [
      "meeting_translation_connection",
      "번역에 쓸 Claude 연결이 없거나 바뀌어 번역할 수 없어요. 다른 연결로 바꿔 보내지 않아요.",
    ],
    ["meeting_translation_model", "이 계정은 Claude Haiku 5.5를 쓸 수 없어 번역을 켤 수 없어요."],
    ["meeting_not_allowed", "회의록 권한이 없어져 번역이 멈췄어요."],
  ] as const) {
    const halted = panel({
      translation: {
        sourceLang: "ko",
        targetLang: "en",
        available: false,
        reason: code,
        active: false,
        halted: code,
      },
    });
    // P3 (round 5): never a button beside "Haiku 불가" — no re-approval at all.
    expect(halted).not.toContain("meeting-translation-reapprove");
    expect(halted).not.toContain("다시 켜기");
    expect(between(halted, "meeting-translation-halted")).toEqual([`${text} ${MEETING_TRANSLATION_HALTED}`]);
    expect(halted).not.toContain("meeting-translation-unavailable");
    expect(halted).toMatch(/<option value="ja" disabled=""/);
    expect(halted).toMatch(
      /disabled=""[^>]*data-testid="meeting-translation-target"|data-testid="meeting-translation-target"[^>]*disabled=""/,
    );
    expect(halted).not.toContain("meeting-translation-panel-notice");
  }
  expect(MEETING_TRANSLATION_HALTED).toBe("이 회의에서는 다시 켤 수 없어요. 새 회의에서 번역을 켜 주세요.");
});

it("PR #289 RD6 (P3): an ended meeting says why its translation halted — the language choice only while it records", () => {
  const done = panel({
    status: "done",
    translation: {
      sourceLang: "ko",
      targetLang: "en",
      available: false,
      reason: "meeting_interrupted",
      active: false,
      halted: "meeting_interrupted",
    },
  });
  expect(between(done, "meeting-translation-halted")).toEqual(["서버가 다시 시작되어 번역이 멈췄어요."]);
  expect(done).not.toContain("meeting-translation-target");
  expect(done).not.toContain(MEETING_TRANSLATION_HALTED);
  // A meeting turned off and never translated, ended and halted: the reason still shown.
  const off = panel({
    status: "failed",
    translation: {
      sourceLang: "ko",
      targetLang: null,
      available: false,
      reason: "meeting_switched_off",
      active: false,
      halted: "meeting_switched_off",
    },
  });
  expect(between(off, "meeting-translation-halted")).toEqual([
    "관리자가 회의록 모드를 꺼서 번역이 멈췄어요.",
  ]);
  expect(off).not.toContain("meeting-translation-target");
});

const T = (word: string): MeetingTranscript => ({
  ...TRANSCRIPT,
  pieces: TRANSCRIPT.pieces.map((p) => ({
    ...p,
    segments: p.segments.map((x, i) =>
      i === 0 ? { ...x, translation: { lang: "en" as const, text: word } } : x,
    ),
  })),
});

it("PR #289 r11, r12: a translated meeting shows only a transcript it adopted — whole (words, held words, translations)", () => {
  // Re-entered with a cache from while it recorded (nothing adopted yet): the cache's words, no translation.
  const reentered = panel({}, TRANSCRIPT, false);
  expect(reentered).not.toContain("[en] 안녕하세요");
  expect(reentered).toContain("안녕하세요");
  // Adopted (the subscription's snapshot): shown.
  expect(between(panel({}), "meeting-translation")).toContain("[en] 안녕하세요");
  // The adopted transcript is shown whole — its words and held words too, not the cache's older ones.
  const cache = { ...T("old"), liveTail: [] };
  const adopted: MeetingTranscript = {
    ...T("new"),
    liveTail: [{ seq: 1, index: 3, text: "새 꼬리" }] as MeetingTranscript["liveTail"],
    pieces: T("new").pieces.map((p) => ({
      ...p,
      segments: p.segments.map((x, i) => (i === 0 ? { ...x, text: "새 원문" } : x)),
    })),
  };
  const shown = shownTranscript(cache, adopted, true)!;
  expect(shown.pieces[0]!.segments[0]).toMatchObject({ text: "새 원문", translation: { text: "new" } });
  expect(shown.liveTail).toEqual(adopted.liveTail);
  // Nothing adopted: the cache's words, every translation removed.
  const plain = shownTranscript(cache, null, true)!;
  expect(plain.pieces[0]!.segments[0]!.text).toBe("안녕하세요");
  expect(plain.pieces[0]!.segments.every((x) => !x.translation)).toBe(true);
  // A meeting never translated: the cache as it is.
  expect(shownTranscript(cache, null, false)).toBe(cache);
  // The real panel with an adopted transcript: its words and its translations, together.
  const html = panel({}, adopted);
  expect(between(html, "meeting-translation")).toContain("new");
  expect(html).toContain("새 원문");
});

it("PR #289 r11, r12: every read is its own — a panel mounted again (the same QueryClient) sends a new request", async () => {
  // The read numbers are the page's, never reset by a remount.
  const a = nextTranslationRead();
  const b = nextTranslationRead();
  expect(b).toBeGreaterThan(a);
  const client = new QueryClient();
  let calls = 0;
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const fn = async () => {
    calls++;
    await slow;
    return T(`call ${calls}`);
  };
  // The shared transcript's read and a first mount's read still in flight; the panel mounted again: its own read.
  const shared = client.fetchQuery({ queryKey: ["meeting-transcript", "m"], queryFn: fn });
  const first = client.fetchQuery({
    queryKey: translationReadKey("m", a),
    queryFn: fn,
    staleTime: 0,
    gcTime: 0,
  });
  const again = client.fetchQuery({
    queryKey: translationReadKey("m", b),
    queryFn: fn,
    staleTime: 0,
    gcTime: 0,
  });
  release();
  await Promise.all([shared, first, again]);
  expect(calls).toBe(3);
  client.clear();
  // Two reads overlapping: only the latest one's answer is adopted.
  let s = translationSourceReducer(TRANSLATION_SOURCE, { type: "reveal", nonce: a });
  s = translationSourceReducer(s, { type: "reveal", nonce: b });
  s = translationSourceReducer(s, { type: "read", nonce: a, transcript: T("before") });
  expect(s.source).toBeNull();
  s = translationSourceReducer(s, { type: "read", nonce: b, transcript: T("after") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "after" });
});

it("PR #289 r11: a read and the stream in either order — the stream's newer snapshot wins", () => {
  const n1 = nextTranslationRead();
  let s = translationSourceReducer(TRANSLATION_SOURCE, { type: "reveal", nonce: n1 });
  s = translationSourceReducer(s, { type: "snapshot", transcript: T("stream") });
  s = translationSourceReducer(s, { type: "read", nonce: n1, transcript: T("read") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "stream" });
  const n2 = nextTranslationRead();
  s = translationSourceReducer(s, { type: "reveal", nonce: n2 });
  expect(s.source).toBeNull();
  s = translationSourceReducer(s, { type: "read", nonce: n2, transcript: T("read2") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "read2" });
  const n3 = nextTranslationRead();
  s = translationSourceReducer(s, { type: "reveal", nonce: n3 });
  s = translationSourceReducer(s, { type: "readFailed", nonce: n3 });
  expect(s.source).toBeNull();
});

it("PR #289 r13 P1: translation turned off — the adopted transcript stays shown (never the cache's again)", () => {
  const adopted = T("adopted");
  const cache = T("cache");
  // The adopted transcript is chosen first, whatever the meeting says now.
  expect(shownTranscript(cache, adopted, false)).toBe(adopted);
  expect(shownTranscript(cache, adopted, true)).toBe(adopted);
  // The real panel: translation off (targetLang null), the adopted transcript (the subscription's) still shown.
  const off = panel(
    { translation: { sourceLang: "ko", targetLang: null, available: true, reason: null, active: false } },
    adopted,
  );
  expect(between(off, "meeting-translation")).toContain("adopted");
});

it("PR #289 r13 P2: '번역 숨기기' follows what the list shows — not the cache's translations", () => {
  // The cache holds translations, nothing adopted yet (none shown) and translation now off: no button to hide nothing.
  const off = {
    translation: { sourceLang: "ko", targetLang: null, available: true, reason: null, active: false },
  };
  expect(panel(off, TRANSCRIPT, false)).not.toContain("meeting-translation-hide");
  // Adopted with translations: the button is there.
  expect(panel(off, TRANSCRIPT, true)).toContain("meeting-translation-hide");
});

it("PR #289 r13 P2: the panel's opening read never removes a snapshot this subscription sent since the mount", () => {
  // A snapshot first (after the mount), then the opening read begins: the snapshot stays adopted.
  let s = translationSourceReducer(TRANSLATION_SOURCE, { type: "snapshot", transcript: T("first snapshot") });
  const n = nextTranslationRead();
  s = translationSourceReducer(s, { type: "open", nonce: n });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "first snapshot" });
  // Its answer is dropped: a snapshot came since the mount.
  s = translationSourceReducer(s, { type: "read", nonce: n, transcript: T("older read") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "first snapshot" });
  // No snapshot since the mount: the opening read is adopted.
  const m = nextTranslationRead();
  let o = translationSourceReducer(TRANSLATION_SOURCE, { type: "open", nonce: m });
  expect(o.source).toBeNull();
  o = translationSourceReducer(o, { type: "read", nonce: m, transcript: T("opening read") });
  expect(o.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "opening read" });
  // Shown again (펼치기·보이기) is different: it clears what was adopted until its own read answers.
  const r = nextTranslationRead();
  o = translationSourceReducer(o, { type: "reveal", nonce: r });
  expect(o.source).toBeNull();
});
