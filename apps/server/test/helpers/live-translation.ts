import { expect } from "vitest";
import {
  MEETING_LIVE_AT_HEADER,
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  MEETING_SESSION_HEADER,
  MEETING_TRANSLATION_MODEL,
  type CreateMeetingResponse,
} from "@agentlee/shared";
import type { LiveAnswer, LiveWorkerFactory } from "../../src/meetings/live-worker.js";
import type { TranslationLimits } from "../../src/meetings/translate.js";
import { defaultScript, FakeRuntime, typedText, type FakeStep } from "../../src/runtime/fake.js";
import type { ModelCapability } from "../../src/runtime/adapter.js";
import { knownSecrets } from "../../src/secrets/known.js";
import { closers, start, WRITE, type Script } from "./meeting-app.js";

/**
 * #300 provisional translation (A) test helpers (PR #302): the meeting app with a fake live worker and a FakeRuntime
 * whose translation answer a test may choose, and the steps a test drives (frames, ticks, adopted results). Synthetic
 * values only.
 */

export const RATE = 16_000;
export const MODELS: ModelCapability[] = [
  { id: "fake-large", label: "Fake Large", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  {
    id: MEETING_TRANSLATION_MODEL,
    label: "Haiku 5.5",
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
];
export const isTranslation = (text: string) => typedText(text).trim().startsWith("<meeting_translation>");
export const bodyOf = (input: string) =>
  JSON.parse(typedText(input).trim().split("\n")[1]!) as {
    source: string;
    target: string;
    context: { id: string; text: string }[];
    lines: { id: string; text: string }[];
  };

/** Speech-like PCM: 200 ms bursts of a 300 Hz tone, 100 ms of silence. */
export function speech(ms: number, amp = 3000): Buffer {
  const n = Math.round((ms * RATE) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const k = i % 4800;
    b.writeInt16LE(k < 3200 ? Math.round(amp * Math.sin((2 * Math.PI * 300 * i) / RATE)) : 0, i * 2);
  }
  return b;
}

/**
 * The provisional worker, scripted: every call answers `next()`'s lines (one segment each, half a second apart from the
 * window's start, or from `start` seconds) — never a process.
 */
export function fakeLive() {
  const st = { next: (): (string | { text: string; start: number })[] => ["잠정"], calls: 0 };
  const factory: LiveWorkerFactory = ({ gen }) => {
    let up = false;
    return {
      gen,
      async start() {
        up = true;
        return true;
      },
      async request(): Promise<LiveAnswer> {
        st.calls++;
        const lines = st.next();
        return {
          ok: true,
          secs: 0.1,
          segments: lines.map((l, i) =>
            typeof l === "string"
              ? { start: i * 0.5, end: i * 0.5 + 0.4, text: l }
              : { start: l.start, end: l.start + 0.4, text: l.text },
          ),
        };
      },
      async stop() {
        up = false;
        return "exited" as const;
      },
      exited: async () => undefined,
      alive: () => up,
    };
  };
  return { st, factory };
}

export function register(value: string) {
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
}

export type Hook = (text: string) => FakeStep[] | undefined;

export async function setup(
  o: { hook?: Hook; script?: Script; concurrent?: number; limits?: Partial<TranslationLimits> } = {},
) {
  const live = fakeLive();
  const rt = new FakeRuntime({
    runTools: true,
    models: MODELS,
    script: (input, memory) => {
      if (isTranslation(input.text)) {
        const steps = o.hook?.(input.text);
        if (steps) return steps;
      }
      return defaultScript(input, memory);
    },
  });
  const t = await start({
    liveWorker: live.factory,
    runtime: rt,
    translation: { backoffMs: 0, ...(o.concurrent ? { concurrent: o.concurrent } : {}), ...o.limits },
    ...(o.script ? { script: o.script } : {}),
  });
  const svc = t.app.meetings!;
  const make = async (body: Record<string, unknown>) => {
    const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", body);
    expect(r.statusCode, r.body).toBe(201);
    return r.json<CreateMeetingResponse>();
  };
  /** `secs` seconds of speech of piece `seq` from second `from`, one-second frames, the clock a second on each. */
  const speak = async (m: CreateMeetingResponse, seq: number, from: number, secs: number) => {
    for (let k = 0; k < secs; k++) {
      t.clock.t += 1000;
      const sample = (from + k) * RATE;
      const r = await t.app.inject({
        method: "PUT",
        url: `/api/meetings/${m.conversation.id}/live`,
        headers: {
          ...WRITE,
          cookie: t.f.cookies.owner,
          "content-type": "application/octet-stream",
          [MEETING_SESSION_HEADER]: m.recorderSession,
          [MEETING_LIVE_SEQ_HEADER]: String(seq),
          [MEETING_LIVE_SAMPLE_HEADER]: String(sample),
          [MEETING_LIVE_AT_HEADER]: String((seq - 1) * 30 * RATE + sample),
        },
        payload: speech(1000),
      });
      expect(r.statusCode, r.body).toBe(200);
    }
  };
  /** One provisional tick and its step, then the translation's passes to their end. */
  const tick = async () => {
    svc.liveTick();
    await svc.idle();
    svc.wake();
    await svc.translationIdle();
  };
  /** Two adopted results in a row (new sound before each), the worker answering these lines. */
  const results = async (
    m: CreateMeetingResponse,
    seq: number,
    from: number,
    ...answers: (string | { text: string; start: number })[][]
  ) => {
    let at = from;
    for (const a of answers) {
      await speak(m, seq, at, 2);
      at += 2;
      live.st.next = () => a;
      await tick();
    }
    return at;
  };
  /** One adopted result without waiting for the translation (a call held at its gate stays held). */
  const adopt = async (m: CreateMeetingResponse, seq: number, at: number, lines: string[]) => {
    await speak(m, seq, at, 2);
    live.st.next = () => lines;
    svc.liveTick();
    await svc.idle();
    svc.wake();
    return at + 2;
  };
  const translations = () => rt.turnLog.filter((x) => isTranslation(x.input));
  const provisional = (id: string) => svc.snapshot(id, { provisional: true })?.provisional ?? null;
  return { ...t, svc, live, rt, make, speak, tick, results, adopt, translations, provisional };
}
export type T = Awaited<ReturnType<typeof setup>>;

/** The worker's start, once. */
export async function warm(t: T, m: CreateMeetingResponse) {
  await t.speak(m, 1, 0, 3);
  t.live.st.next = () => ["준비"];
  await t.tick();
  await t.tick();
}
