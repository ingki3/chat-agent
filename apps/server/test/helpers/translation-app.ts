import { expect, vi } from "vitest";
import {
  MEETING_TRANSLATION_MODEL,
  meetingLines,
  type CreateMeetingResponse,
  type MeetingTranscript,
} from "@agentlee/shared";
import type { ModelCapability, RuntimeRegistry } from "../../src/runtime/adapter.js";
import type { TranslationLimits } from "../../src/meetings/translate.js";
import { defaultScript, FakeRuntime, typedText, type FakeStep } from "../../src/runtime/fake.js";
import { knownSecrets } from "../../src/secrets/known.js";
import { closers, piece, SPEECH, start, type Script } from "./meeting-app.js";

/**
 * 회의록 모드 실시간 번역 (#287) test helpers (PR #289 review rounds): a FakeRuntime with Haiku whose translation answer
 * a test may choose, the meeting app with no retry waits, Claude connections, and reads of what was sent, stored and
 * shown. Synthetic values only.
 */

export type App = Awaited<ReturnType<typeof start>>;

export const MODELS: ModelCapability[] = [
  { id: "fake-large", label: "Fake Large", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  {
    id: MEETING_TRANSLATION_MODEL,
    label: "Haiku 5.5",
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
];
export const L = (tag: string) => `${tag} ${"가".repeat(140)}`;
export const TEXTS: Record<number, string> = {
  100: L("첫째"),
  101: L("둘째"),
  200: L("셋째"),
  201: L("넷째"),
  300: L("다섯째"),
  301: L("여섯째"),
  400: L("일곱째"),
  401: L("여덟째"),
};
export const CLAUDE_KEY = `sk-ant-TRANSLATEFAKE${"t".repeat(24)}`;

export const isTranslation = (text: string) => typedText(text).trim().startsWith("<meeting_translation>");
export const body = (text: string) =>
  JSON.parse(typedText(text).trim().split("\n")[1]!) as {
    target: string;
    lines: { id: string; text: string }[];
  };
export const answer = (text: string, before: FakeStep[] = []): FakeStep[] => [
  ...before,
  ...defaultScript({ text, model: MEETING_TRANSLATION_MODEL }, []),
];
/** An answer with chosen translations for some lines (the default `[en] …` for the others). */
export const answerWith = (text: string, chosen: Record<string, string>): FakeStep[] => [
  {
    text: JSON.stringify({
      translations: body(text).lines.map((l) => ({ id: l.id, text: chosen[l.id] ?? `[en] ${l.text}` })),
    }),
  },
];

export type Hook = { translate?: (text: string) => FakeStep[] | undefined };
export function runtime(hook: Hook, o: { needsConnection?: boolean } = {}) {
  return new FakeRuntime({
    runTools: true,
    models: MODELS,
    ...(o.needsConnection ? { needsConnection: true } : {}),
    script: (input, memory) => {
      if (isTranslation(input.text)) {
        const steps = hook.translate?.(input.text);
        if (steps) return steps;
      }
      return defaultScript(input, memory);
    },
  });
}

export async function app(
  o: {
    backoffMs?: number;
    script?: Script;
    hook?: Hook;
    needsConnection?: boolean;
    rt?: FakeRuntime;
    texts?: Record<number, string>;
    /** More of the translation's limits (one line per batch, no context …). */
    limits?: Partial<TranslationLimits>;
    /** The app's runtimes (e.g. Claude and Codex both); the test's `rt` should be one of them. */
    runtimes?: RuntimeRegistry;
    /**
     * #300 (B1): held lines translated early too. Off by default here: these files test #287's rules of the confirmed
     * lines alone (`meetings-translation-early.test.ts` tests them with the early batches).
     */
    early?: boolean;
  } = {},
) {
  const rt = o.rt ?? runtime(o.hook ?? {}, o);
  const t = await start({
    runtime: rt,
    script: { ...o.script, texts: o.texts ?? TEXTS },
    translation: { backoffMs: o.backoffMs ?? 0, early: o.early ?? false, ...o.limits },
    ...(o.runtimes ? { app: { runtimes: o.runtimes } } : {}),
  });
  return { ...t, rt };
}

/** Claude connections for the owner: a personal one and a shared one, both passed. */
export function connect(t: App) {
  const store = t.app.connections!.store;
  const make = (personal: boolean) => {
    const c = store.create({
      runtime: "claude-code",
      authType: "api_key",
      scope: personal ? "personal" : "shared",
      owner: personal ? t.f.users.owner : null,
      createdBy: t.f.users.admin.id,
      secret: `${CLAUDE_KEY}${personal ? "p" : "s"}`,
    } as never) as { id: string };
    store.setTestResult(c.id, "passed", "ok", 1);
    return c.id;
  };
  return { personal: make(true), shared: make(false) };
}

export async function create(t: App, bodyIn: Record<string, unknown> = {}) {
  const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", bodyIn);
  expect(r.statusCode, r.body).toBe(201);
  return r.json<CreateMeetingResponse>();
}
export async function upload(t: App, m: CreateMeetingResponse, seqs: number[]) {
  for (const seq of seqs) {
    await t.upload(m, seq, piece(SPEECH(seq * 100)));
    await t.idle();
  }
}
export async function feed(t: App, m: CreateMeetingResponse, seqs: number[]) {
  await upload(t, m, seqs);
  await t.app.meetings!.translationIdle();
}
export async function shown(t: App, id: string) {
  return shownOf(await t.transcript(id));
}
export const shownOf = (tr: MeetingTranscript) =>
  Object.fromEntries(
    meetingLines(tr).flatMap((l) => (l.kind === "speech" && l.translation ? [[l.id, l.translation]] : [])),
  );
/** RC2: a read's texts joined in the order they are shown — each line's words, then its translation. */
export const joinedDisplay = (tr: MeetingTranscript) =>
  meetingLines(tr)
    .flatMap((l) =>
      l.kind === "speech" ? [l.text, l.translation && "text" in l.translation ? l.translation.text : ""] : [],
    )
    .join("");
export const turns = (t: { rt: FakeRuntime }) => t.rt.turnLog.filter((x) => isTranslation(x.input));
export const rows = (t: App, id: string) =>
  t.db.$client
    .prepare(
      "select seq, line_index, status, attempts, text from meeting_translations where meeting_id = ? order by seq, line_index",
    )
    .all(id) as { seq: number; line_index: number; status: string; attempts: number; text: string | null }[];
export const joinedRows = (t: App, id: string) =>
  rows(t, id)
    .map((r) => r.text ?? "")
    .join("");
export const joinedShown = (s: Record<string, { text?: string }>) =>
  Object.entries(s)
    .sort(([a], [b]) => {
      const [as, ai] = a.split(".").map(Number);
      const [bs, bi] = b.split(".").map(Number);
      return as! - bs! || ai! - bi!;
    })
    .map(([, v]) => v.text ?? "")
    .join("");
export function register(value: string) {
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
}
/** Until the first translation turn is in flight (held at its gate). */
export const inFlight = (t: { rt: FakeRuntime }, n = 1) => vi.waitFor(() => expect(turns(t)).toHaveLength(n));
