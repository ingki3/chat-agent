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
  TRANSLATION_SOURCE,
  translationReadKey,
  translationRevealNeedsRead,
  translationSourceReducer,
  withTranslationsOf,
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

it("PR #289 r11: translations never come from the shared cache — only this panel's snapshot or its own read", () => {
  // Re-entered with a cache from while it recorded (no snapshot yet, no read yet): no translation shown.
  const reentered = panel({}, TRANSCRIPT, false);
  expect(reentered).not.toContain("[en] 안녕하세요");
  expect(reentered).toContain("안녕하세요");
  // Its own source (the subscription's snapshot): shown.
  expect(between(panel({}), "meeting-translation")).toContain("[en] 안녕하세요");
  // The list's words come from the cache, each translation from the source only.
  const shown = withTranslationsOf(T("old"), T("new"));
  expect(shown.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "new" });
  expect(withTranslationsOf(T("old"), null).pieces[0]!.segments.every((x) => !x.translation)).toBe(true);
});

it("PR #289 r11: an in-flight read is never reused — each action's read is its own, an older one's answer dropped", async () => {
  let s = translationSourceReducer(TRANSLATION_SOURCE, { type: "reveal" }); // nonce 1 (e.g. the panel opened)
  s = translationSourceReducer(s, { type: "reveal" }); // nonce 2 (번역 보이기, while 1 is in flight)
  // The first read's (older) answer: dropped — nothing shown.
  s = translationSourceReducer(s, { type: "read", nonce: 1, transcript: T("before") });
  expect(s.source).toBeNull();
  s = translationSourceReducer(s, { type: "read", nonce: 2, transcript: T("after") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "after" });
  // A real QueryClient: a read of its own key is a new request even while the shared transcript's is in flight.
  const client = new QueryClient();
  let calls = 0;
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const fn = async () => {
    calls++;
    await slow;
    return T(`call ${calls}`);
  };
  const shared = client.fetchQuery({ queryKey: ["meeting-transcript", "m"], queryFn: fn });
  const own1 = client.fetchQuery({
    queryKey: translationReadKey("m", 1),
    queryFn: fn,
    staleTime: 0,
    gcTime: 0,
  });
  const own2 = client.fetchQuery({
    queryKey: translationReadKey("m", 2),
    queryFn: fn,
    staleTime: 0,
    gcTime: 0,
  });
  release();
  await Promise.all([shared, own1, own2]);
  expect(calls).toBe(3);
  client.clear();
});

it("PR #289 r11: a read and the stream in either order — the stream's newer snapshot wins", () => {
  // The read begins, then the subscription's snapshot comes, then the (older) read answers: dropped.
  let s = translationSourceReducer(TRANSLATION_SOURCE, { type: "reveal" });
  s = translationSourceReducer(s, { type: "snapshot", transcript: T("stream") });
  s = translationSourceReducer(s, { type: "read", nonce: 1, transcript: T("read") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "stream" });
  // The snapshot first, then a read begun after it: the read applies (nothing newer came).
  s = translationSourceReducer(s, { type: "reveal" });
  expect(s.source).toBeNull();
  s = translationSourceReducer(s, { type: "read", nonce: 2, transcript: T("read2") });
  expect(s.source?.pieces[0]!.segments[0]!.translation).toEqual({ lang: "en", text: "read2" });
  // A failed read shows nothing (until a snapshot or another read).
  s = translationSourceReducer(s, { type: "reveal" });
  s = translationSourceReducer(s, { type: "readFailed", nonce: 3 });
  expect(s.source).toBeNull();
});

it("PR #289 r11: the subscription evicted (or ended, refused, retrying) — '받아쓰기 펼치기' and '번역 보이기' each read anew", () => {
  for (const phase of ["evicted", "ended", "refused", "retrying", "connecting"] as const)
    expect(translationRevealNeedsRead(phase, true)).toBe(true);
  // Live: its snapshots keep the translations current — no read.
  expect(translationRevealNeedsRead("live", true)).toBe(false);
  // A meeting never translated reads nothing more (the e2e's "no read after the end").
  expect(translationRevealNeedsRead("ended", false)).toBe(false);
  expect(translationRevealNeedsRead("evicted", false)).toBe(false);
  // Each of the two actions makes a read of its own: nothing shown until it answers.
  let s = translationSourceReducer(TRANSLATION_SOURCE, {
    type: "snapshot",
    transcript: T("last before evicted"),
  });
  s = translationSourceReducer(s, { type: "reveal" }); // 받아쓰기 펼치기
  expect(s.source).toBeNull();
  s = translationSourceReducer(s, { type: "read", nonce: s.nonce, transcript: T("masked now") });
  s = translationSourceReducer(s, { type: "reveal" }); // 번역 보이기
  expect(s.source).toBeNull();
  expect(s.pending?.nonce).toBe(2);
});
