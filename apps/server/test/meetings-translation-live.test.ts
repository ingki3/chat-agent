import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEETING_LIVE_AT_HEADER,
  MEETING_LIVE_SAMPLE_HEADER,
  MEETING_LIVE_SEQ_HEADER,
  MEETING_SESSION_HEADER,
  MEETING_TRANSLATION_MODEL,
  type CreateMeetingResponse,
} from "@agentlee/shared";
import type { LiveAnswer, LiveWorkerFactory } from "../src/meetings/live-worker.js";
import {
  agreedSentences,
  fieldsClean,
  encodedStart,
  judgeCells,
  MeetingTranslator,
  type TranslationLimits,
} from "../src/meetings/translate.js";
import { defaultScript, FakeRuntime, releaseGate, typedText, type FakeStep } from "../src/runtime/fake.js";
import type { ModelCapability } from "../src/runtime/adapter.js";
import { knownMasks, knownPieceAtStart, knownSecrets } from "../src/secrets/known.js";
import { closers, piece, SPEECH, start, WRITE, type Script } from "./helpers/meeting-app.js";
import { shownText } from "../../web/test/helpers/transcript-text.js";
import { answerWith as answerLines, rows as storedRows } from "./helpers/translation-app.js";

vi.mock("../../web/src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * #300 (A): the provisional translation — complete sentences two adopted provisional results in a row agree on, sent
 * without context, shown under the provisional text (the live stream's only: never stored, never in `GET`, the turn's
 * note or the tool), masked with it in the order shown; withdrawn on a commit, a change of what it translated, a
 * registration; at most one call on the server, after the confirmed work. The provisional worker is a fake (no
 * process, no model), the runner scripted, the runtime the FakeRuntime; synthetic values only.
 */

const RATE = 16_000;
const MODELS: ModelCapability[] = [
  { id: "fake-large", label: "Fake Large", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  {
    id: MEETING_TRANSLATION_MODEL,
    label: "Haiku 5.5",
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
];
const isTranslation = (text: string) => typedText(text).trim().startsWith("<meeting_translation>");
const bodyOf = (input: string) =>
  JSON.parse(typedText(input).trim().split("\n")[1]!) as {
    source: string;
    target: string;
    context: { id: string; text: string }[];
    lines: { id: string; text: string }[];
  };

describe("agreedSentences (A1): the complete sentences two results agree on", () => {
  it("the common prefix up to its last sentence end", () => {
    expect(agreedSentences("회의를 시작합니다. 오늘", "회의를 시작합니다. 오늘 안건은")).toBe(
      "회의를 시작합니다.",
    );
    expect(agreedSentences("A. B. C", "A. B. D")).toBe("A. B.");
    expect(agreedSentences("Hello", "Hello world")).toBe("");
    expect(agreedSentences("", "Hello. world")).toBe("");
  });

  it("the very end of both: a sentence only when both end there (never right after a digit)", () => {
    expect(agreedSentences("Done.", "Done.")).toBe("Done.");
    expect(agreedSentences("Done.", "Done. More")).toBe("Done.");
    expect(agreedSentences("Done.", "Done.x")).toBe("");
    expect(agreedSentences("It costs 3.", "It costs 3.")).toBe("");
    expect(agreedSentences("It costs 3.", "It costs 3.5 dollars.")).toBe("");
  });

  it("a decimal point is never a sentence end; a period after a number before a blank is", () => {
    expect(agreedSentences("값은 3.5 입니다 그리고", "값은 3.5 입니다 그리고 또")).toBe("");
    expect(agreedSentences("In 2024. Next one", "In 2024. Next two")).toBe("In 2024.");
  });

  it("Japanese and Chinese: a full-width end ends a sentence without a blank", () => {
    expect(agreedSentences("今日は晴れ。明日は雨。あさ", "今日は晴れ。明日は雨。あさって")).toBe(
      "今日は晴れ。明日は雨。",
    );
    expect(agreedSentences("今天下雨。明天", "今天下雨。后天")).toBe("今天下雨。");
    expect(agreedSentences("本当？うん", "本当？ええ")).toBe("本当？");
  });

  it("a closing mark after the end goes with its sentence; a result that withdrew a sentence agrees on less", () => {
    expect(agreedSentences('He said "yes." Then', 'He said "yes." Then we')).toBe('He said "yes."');
    expect(agreedSentences("A. B. C.", "A. X. C.")).toBe("A.");
  });
});

/** Speech-like PCM: 200 ms bursts of a 300 Hz tone, 100 ms of silence. */
function speech(ms: number, amp = 3000): Buffer {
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
function fakeLive() {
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

function register(value: string) {
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
}

type Hook = (text: string) => FakeStep[] | undefined;

async function setup(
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
type T = Awaited<ReturnType<typeof setup>>;

/** The worker's start, once. */
async function warm(t: T, m: CreateMeetingResponse) {
  await t.speak(m, 1, 0, 3);
  t.live.st.next = () => ["준비"];
  await t.tick();
  await t.tick();
}

describe("#300 (A): the provisional translation", () => {
  it("two results agreeing on a complete sentence: it alone is sent (no context), shown under the provisional text — never stored or read by anything else", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.results(m, 1, 3, ["회의를 시작합니다. 오늘"], ["회의를 시작합니다. 오늘 안건은"]);
    const sent = t.translations();
    expect(sent).toHaveLength(1);
    expect(bodyOf(sent[0]!.input)).toEqual({
      source: "ko",
      target: "en",
      context: [],
      lines: [{ id: "0.0", text: "회의를 시작합니다." }],
    });
    expect(sent[0]!.model).toBe(MEETING_TRANSLATION_MODEL);
    expect(t.provisional(id)).toEqual({
      text: "회의를 시작합니다. 오늘 안건은",
      translation: "[en] 회의를 시작합니다.",
    });
    // The page: dimmed under the provisional text, said to be provisional.
    const ev = t.svc.snapshot(id, { provisional: true })!;
    expect(shownText(ev)).toContain("(잠정) [en] 회의를 시작합니다.");
    // Never stored, never in GET, the turn's note, the tool, a snapshot without the provisional lines.
    const rows = t.db.$client.prepare("select text from meeting_translations").all();
    expect(JSON.stringify(rows)).not.toContain("시작합니다");
    expect(JSON.stringify(await t.transcript(id))).not.toContain("시작합니다");
    const reader = { userId: t.f.users.owner.id, conversationId: id };
    expect(t.svc.turnNote(reader)).not.toContain("시작합니다");
    expect(JSON.stringify(t.svc.readTool(reader, {}))).not.toContain("시작합니다");
    expect(JSON.stringify(t.svc.snapshot(id))).not.toContain("시작합니다");
    expect(JSON.stringify(t.svc.snapshot(id, { original: true, provisional: true }))).not.toContain("[en]");
    // The usage: its own row, the translation's purpose.
    const usage = t.db.$client
      .prepare("select run_id from usage_records where purpose = 'meeting_translation'")
      .all() as { run_id: string }[];
    expect(usage).toHaveLength(1);
    expect(usage[0]!.run_id.startsWith("meeting-translation:")).toBe(true);
    // Logged: its time, never a word.
    expect(t.log.join("")).toContain("meeting.translation_live");
    expect(t.log.join("")).not.toContain("시작합니다");
  });

  it("the next sentence agreed: only it is sent, the earlier answer kept; an earlier sentence changed: withdrawn", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["첫 문장입니다. 둘"], ["첫 문장입니다. 둘째 문장"]);
    at = await t.results(
      m,
      1,
      at,
      ["첫 문장입니다. 둘째 문장입니다. 셋"],
      ["첫 문장입니다. 둘째 문장입니다. 셋째"],
    );
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual([
      "첫 문장입니다.",
      "둘째 문장입니다.",
    ]);
    expect(t.provisional(id)?.translation).toBe("[en] 첫 문장입니다. [en] 둘째 문장입니다.");
    // The first sentence heard differently now: what was translated no longer begins the text — withdrawn at once.
    await t.speak(m, 1, at, 2);
    t.live.st.next = () => ["첫 문장이었어요. 둘째 문장입니다. 셋째"];
    await t.tick();
    expect(t.provisional(id)).toEqual({ text: "첫 문장이었어요. 둘째 문장입니다. 셋째" });
  });

  it("no sentence end: nothing is sent (no forced send); a sentence still changing: nothing either", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    const at = await t.results(
      m,
      1,
      3,
      ["끝없이 이어지는 말"],
      ["끝없이 이어지는 말 그리고"],
      ["끝없이 이어지는 말 그리고 또"],
    );
    await t.results(m, 1, at, ["바뀐 문장. 하나"], ["다른 문장. 하나"]);
    expect(t.translations()).toEqual([]);
    expect(t.provisional(id)?.translation).toBeUndefined();
  });

  it("a confirmed commit withdraws it; the confirmed line says 번역 중, then its own translation", async () => {
    const first = `첫째확정 ${"가".repeat(140)}`;
    const t = await setup({ script: { texts: { 100: first, 101: `둘째확정 ${"나".repeat(140)}` } } });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.results(m, 1, 3, ["확정 전 문장입니다. 그"], ["확정 전 문장입니다. 그리고"]);
    expect(t.provisional(id)?.translation).toBe("[en] 확정 전 문장입니다.");
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    // Its piece confirmed: its provisional lines and their translation go.
    expect(t.provisional(id)).toBeNull();
    await t.svc.translationIdle();
    const snap = t.svc.snapshot(id, { provisional: true })!;
    expect(JSON.stringify(snap)).not.toContain("확정 전 문장");
  });

  it("a late answer is dropped: its sentence changed (or a commit came) while the call was under way", async () => {
    let gated = true;
    const t = await setup({ hook: (x) => (gated ? withGate(x, "a300-late") : undefined) });
    closers.push(async () => releaseGate("a300-late"));
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.speak(m, 1, 3, 2);
    t.live.st.next = () => ["늦은 문장입니다. 하"];
    await t.tick();
    await t.speak(m, 1, 5, 2);
    t.live.st.next = () => ["늦은 문장입니다. 하나"];
    t.svc.liveTick();
    await t.svc.idle();
    t.svc.wake();
    await vi.waitFor(() => expect(t.translations()).toHaveLength(1));
    // Meanwhile the sentence is heard differently.
    await t.speak(m, 1, 7, 2);
    t.live.st.next = () => ["늦은 문장이었다. 하나"];
    t.svc.liveTick();
    await t.svc.idle();
    gated = false;
    releaseGate("a300-late");
    await t.svc.translationIdle();
    expect(t.provisional(id)?.translation).toBeUndefined();
  });

  it("a value registered while the call is under way: withdrawn at once; the answer never shown", async () => {
    let gated = true;
    const t = await setup({ hook: (x) => (gated ? withGate(x, "a300-reg") : undefined) });
    closers.push(async () => releaseGate("a300-reg"));
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.speak(m, 1, 3, 2);
    t.live.st.next = () => ["등록 전 zzSYNTHa300val 문장입니다. 하"];
    await t.tick();
    await t.speak(m, 1, 5, 2);
    t.live.st.next = () => ["등록 전 zzSYNTHa300val 문장입니다. 하나"];
    t.svc.liveTick();
    await t.svc.idle();
    t.svc.wake();
    await vi.waitFor(() => expect(t.translations()).toHaveLength(1));
    register("zzSYNTHa300val");
    gated = false;
    releaseGate("a300-reg");
    await t.svc.translationIdle();
    const p = t.provisional(id)!;
    expect(p.translation).toBeUndefined();
    expect(JSON.stringify(p)).not.toContain("zzSYNTHa300val");
  });

  it("RP1 (r7): the provisional text ending in a value's start (its translation slot would follow): nothing sent, nothing shown", async () => {
    // Six characters of it end the provisional text: the page's window ends in a value's start — no fast path.
    register("ALPHA3BETA300X");
    const t = await setup({ hook: (x) => answerWith(x, "BETA300X 정리.") });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.results(m, 1, 3, ["안건을 정리합니다. 다음 ALPHA3"], ["안건을 정리합니다. 다음 ALPHA3"]);
    expect(t.translations()).toEqual([]);
    expect(t.provisional(id)!.translation).toBeUndefined();
    expect(JSON.stringify(t.svc.snapshot(id, { provisional: true }))).not.toContain("BETA300X");
  });
  it("a short prefix of a value at the provisional text's end: nothing of it is sent (RP1 as approved — PR #302 r7)", async () => {
    register("끝접두.ZZQ300VALUE");
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    // Both results agree on the whole text, a sentence end at its very end — four characters of the value.
    await t.results(m, 1, 3, ["앞 문장입니다. 뒤 끝접두."], ["앞 문장입니다. 뒤 끝접두."]);
    expect(t.translations()).toEqual([]);
  });

  it("RP1: a value only made by the turn's JSON form (a quote escaped) in the sentence: nothing is sent", async () => {
    register('zzQ\\"uote300v');
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.results(m, 1, 3, ['값은 zzQ"uote300v 입니다. 다'], ['값은 zzQ"uote300v 입니다. 다음']);
    expect(t.translations()).toEqual([]);
  });
  it("the lines shown before translation was turned on are never sent; what comes after them is", async () => {
    const t = await setup();
    const m = await t.make({});
    const id = m.conversation.id;
    await warm(t, m);
    const at = await t.results(m, 1, 3, ["켜기 전 문장입니다."], ["켜기 전 문장입니다."]);
    const on = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang: "en" });
    expect(on.statusCode).toBe(200);
    // The same lines again (as the worker gives them): nothing of them sent.
    await t.results(m, 1, at, ["켜기 전 문장입니다."], ["켜기 전 문장입니다."]);
    expect(t.translations()).toEqual([]);
    // A line starting after what was heard when it was turned on (a sentence begun there): sent.
    const after = (text: string) => ({ text, start: at + 1 });
    await t.results(
      m,
      1,
      at + 4,
      ["켜기 전 문장입니다.", after("켠 뒤 문장입니다. 둘")],
      ["켜기 전 문장입니다.", after("켠 뒤 문장입니다. 둘째")],
    );
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual(["켠 뒤 문장입니다."]);
  });

  it("자동 감지: sent with `auto`; a source stated as the target: never sent", async () => {
    const t = await setup();
    const auto = await t.make({ sourceLang: "auto", targetLang: "en" });
    await warm(t, auto);
    // Korean after it: no random key the test server registers begins with one (the page's end is strict — RP1).
    await t.results(auto, 1, 3, ["Auto sentence one. 다음"], ["Auto sentence one. 다음은"]);
    expect(t.translations().map((x) => bodyOf(x.input).source)).toEqual(["auto"]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${auto.conversation.id}/stop`, { reason: "user" });
    await t.idle();
    const same = await t.make({ sourceLang: "en", targetLang: "en" });
    await warm(t, same);
    await t.results(same, 1, 3, ["Same sentence one. 다음"], ["Same sentence one. 다음은"]);
    expect(t.translations()).toHaveLength(1);
  });

  it("at most one provisional call on the server, never ahead of confirmed work (A3)", async () => {
    let gated = true;
    const first = `첫째확정 ${"가".repeat(140)}`;
    const t = await setup({
      hook: (x) => (gated ? withGate(x, "a300-one") : undefined),
      script: { texts: { 100: first, 101: `둘째확정 ${"나".repeat(140)}` } },
      concurrent: 2,
    });
    closers.push(async () => releaseGate("a300-one"));
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.speak(m, 1, 3, 2);
    t.live.st.next = () => ["하나의 문장입니다. 둘"];
    await t.tick();
    await t.speak(m, 1, 5, 2);
    t.live.st.next = () => ["하나의 문장입니다. 둘째"];
    t.svc.liveTick();
    await t.svc.idle();
    t.svc.wake();
    // The provisional call under way (held at its gate).
    await vi.waitFor(() => expect(t.svc.translationRunning()).toBe(1));
    // A new sentence agreed while it is under way: no second provisional call.
    await t.speak(m, 1, 7, 2);
    t.live.st.next = () => ["하나의 문장입니다. 둘째 문장입니다. 셋"];
    t.svc.liveTick();
    await t.svc.idle();
    await t.speak(m, 1, 9, 2);
    t.live.st.next = () => ["하나의 문장입니다. 둘째 문장입니다. 셋째"];
    t.svc.liveTick();
    await t.svc.idle();
    t.svc.wake();
    expect(t.svc.translationRunning()).toBe(1);
    expect(t.translations()).toHaveLength(1);
    gated = false;
    releaseGate("a300-one");
    await t.svc.translationIdle();
    // Then the next sentence.
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual([
      "하나의 문장입니다.",
      "둘째 문장입니다.",
    ]);
  });

  it("confirmed work first: while it holds the server's places, no provisional call starts; after it, one does", async () => {
    let gated = true;
    const first = `첫째확정 ${"가".repeat(140)}`;
    const t = await setup({
      hook: (x) => (gated ? withGate(x, "a300-first") : undefined),
      script: { texts: { 100: first, 101: `둘째확정 ${"나".repeat(140)}` } },
      concurrent: 1,
    });
    closers.push(async () => releaseGate("a300-first"));
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    // Pieces 1 and 2 committed: 1.0's batch (confirmed by piece 2) takes the place (held at its gate).
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    t.svc.wake();
    await vi.waitFor(() => expect(t.translations()).toHaveLength(1));
    // Piece 3's provisional lines agree on a sentence meanwhile: no provisional call.
    const at = await t.adopt(m, 3, 0, ["확정 대기 문장입니다. 하"]);
    await t.adopt(m, 3, at, ["확정 대기 문장입니다. 하나"]);
    expect(t.translations().map((x) => bodyOf(x.input).lines.map((l) => l.id))).toEqual([["1.0"]]);
    gated = false;
    releaseGate("a300-first");
    await t.svc.translationIdle();
    t.svc.wake();
    await t.svc.translationIdle();
    expect(t.translations().map((x) => bodyOf(x.input).lines.map((l) => l.id))).toEqual([["1.0"], ["0.0"]]);
    expect(t.provisional(m.conversation.id)?.translation).toBe("[en] 확정 대기 문장입니다.");
  });

  it("the provisional call's usage limit is the connection's: nothing more is sent until it passes", async () => {
    let n = 0;
    const t = await setup({
      hook: (x) => (n++ === 0 ? [{ limit: "한도", retryAfterMs: 3_600_000 }] : answerWith(x, "번역.")),
    });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    const at = await t.results(m, 1, 3, ["한도 문장입니다. 하"], ["한도 문장입니다. 하나"]);
    expect(t.translations()).toHaveLength(1);
    expect((await t.view(id)).translation).toMatchObject({ reason: "meeting_translation_limited" });
    await t.results(m, 1, at, ["한도 문장입니다. 하나 둘. 셋"], ["한도 문장입니다. 하나 둘. 셋넷"]);
    expect(t.translations()).toHaveLength(1);
    // P3 (PR #302 r1): its end logged once with a fixed code and its time.
    const logged = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meeting.translation_live"') && l.includes('"meetingLive":"provisional"'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('"meetingCode":"meeting_translation_limited"');
    expect(logged[0]).toContain('"durationMs"');
  });
});

/** The default translation answer after a gate. */
function withGate(text: string, gate: string): FakeStep[] {
  return [{ gate }, ...defaultScript({ text, model: MEETING_TRANSLATION_MODEL }, [])];
}

/** One chosen translation for the batch's (one) line. */
function answerWith(text: string, translation: string): FakeStep[] {
  const b = bodyOf(text);
  return [{ text: JSON.stringify({ translations: b.lines.map((l) => ({ id: l.id, text: translation })) }) }];
}

describe("PR #302 r1 (A)", () => {
  it("P1: a sentence kept on screen from an older window is not agreed by a result that did not recognize it (the 28 s window moved)", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    // r1: its window from the start — the sentence recognized.
    await t.speak(m, 1, 3, 2);
    t.live.st.next = () => [{ text: "첫 안건입니다.", start: 0 }];
    await t.tick();
    // Past 28 s held (piece 2 begun): r2's window starts after r1's line ended — kept on screen, not recognized again.
    await t.speak(m, 1, 5, 25);
    await t.speak(m, 2, 0, 5);
    t.live.st.next = () => [{ text: "새 안건입니다. 다음", start: 1 }];
    await t.tick();
    expect(t.provisional(m.conversation.id)?.text).toBe("첫 안건입니다. 새 안건입니다. 다음");
    expect(t.translations()).toEqual([]);
    // r2 (PR #302): the new sentence recognized by two results in a row goes — the old line kept before the window
    // never sent, never blocking it.
    await t.speak(m, 2, 5, 1);
    t.live.st.next = () => [{ text: "새 안건입니다. 다음은", start: 1 }];
    await t.tick();
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual(["새 안건입니다."]);
    expect(t.provisional(m.conversation.id)?.translation).toBe("[en] 새 안건입니다.");
  });

  it("P2 (r2): a sentence end the ASR takes back while its call is under way: the late answer is never shown", async () => {
    let gated = true;
    const t = await setup({ hook: (x) => (gated ? withGate(x, "a300-end") : undefined) });
    closers.push(async () => releaseGate("a300-end"));
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.adopt(m, 1, 3, ["주소는 예시. 다"]);
    at = await t.adopt(m, 1, at, ["주소는 예시. 다음"]);
    await vi.waitFor(() => expect(t.translations()).toHaveLength(1));
    // The period is no sentence end any more (no blank after it): the call under way is withdrawn.
    await t.adopt(m, 1, at, ["주소는 예시.한국"]);
    gated = false;
    releaseGate("a300-end");
    await t.svc.translationIdle();
    expect(t.provisional(id)).toEqual({ text: "주소는 예시.한국" });
  });

  it("RP1, RP3: a repeated phrase near a value in the provisional text: nothing of it is sent", async () => {
    register("TRENDXYZ12");
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.results(
      m,
      1,
      3,
      ["XYZ12 문장. 그리고 TRENDXYZ12 문장. 다"],
      ["XYZ12 문장. 그리고 TRENDXYZ12 문장. 다음"],
    );
    expect(t.translations()).toEqual([]);
    expect(t.provisional(id)?.translation).toBeUndefined();
  });

  it("RP3: a sentence end only the safe end would make (`예시.한국`, `한국` the start of a value): nothing is sent", async () => {
    register("한국SECRET9");
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.results(m, 1, 3, ["주소는 예시.한국"], ["주소는 예시.한국"]);
    expect(t.translations()).toEqual([]);
  });
  it("P2: a failed sentence is not asked again — but another sentence agreed after it is (only the same content held back)", async () => {
    let n = 0;
    const t = await setup({ hook: () => (n++ === 0 ? [{ text: "번역할 수 없어요." }] : undefined) });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.results(
      m,
      1,
      3,
      ["아주 길고 긴 첫 문장입니다. 다"],
      ["아주 길고 긴 첫 문장입니다. 다음"],
    );
    expect(t.translations()).toHaveLength(1);
    expect(t.provisional(id)?.translation).toBeUndefined();
    // The same sentence again: not asked again.
    at = await t.results(m, 1, at, ["아주 길고 긴 첫 문장입니다. 다음은"]);
    expect(t.translations()).toHaveLength(1);
    // Another, shorter one: asked.
    await t.results(m, 1, at, ["짧은 문장. 하"], ["짧은 문장. 하나"]);
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual([
      "아주 길고 긴 첫 문장입니다.",
      "짧은 문장.",
    ]);
    expect(t.provisional(id)?.translation).toBe("[en] 짧은 문장.");
  });

  it("P2: the tail starting over (RT2, a hole in the stream) stops the provisional call under way at once", async () => {
    const t = await setup({ hook: (x) => withGate(x, "a300-gap") });
    closers.push(async () => releaseGate("a300-gap"));
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    const at = await t.adopt(m, 1, 3, ["구멍 전 문장입니다. 하"]);
    await t.adopt(m, 1, at, ["구멍 전 문장입니다. 하나"]);
    await vi.waitFor(() => expect(t.svc.translationRunning()).toBe(1));
    // A hole: frames from 3 s later.
    await t.speak(m, 1, at + 3, 1);
    expect(t.svc.translationRunning()).toBe(0);
    releaseGate("a300-gap");
    await t.svc.translationIdle();
    expect(t.provisional(m.conversation.id)?.translation).toBeUndefined();
  });

  it("P2: confirmed work waiting for its meeting's batch under way comes before a provisional call (two places on the server)", async () => {
    let gated = true;
    const t = await setup({
      hook: (x) => (gated ? withGate(x, "a300-pending") : undefined),
      script: {
        texts: {
          100: `첫째확정 ${"가".repeat(140)}`,
          101: `둘째확정 ${"나".repeat(140)}`,
          200: `셋째확정 ${"다".repeat(140)}`,
          201: `넷째확정 ${"라".repeat(140)}`,
          300: `다섯째확정 ${"마".repeat(140)}`,
        },
      },
      limits: { lines: 1 },
    });
    closers.push(async () => releaseGate("a300-pending"));
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    for (const seq of [1, 2, 3]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    // 1.0's batch under way (held at its gate); 2.0's, 2.1's and 3.0's wait for it.
    await vi.waitFor(() => expect(t.translations()).toHaveLength(1));
    expect(t.svc.translationRunning()).toBe(1);
    // Piece 4's provisional lines agree on a sentence meanwhile: one place free, yet no provisional call.
    await t.speak(m, 4, 0, 3);
    t.live.st.next = () => ["준비"];
    for (let i = 0; i < 2; i++) {
      t.svc.liveTick();
      await t.svc.idle();
    }
    const at = await t.adopt(m, 4, 3, ["대기 중 문장입니다. 하"]);
    await t.adopt(m, 4, at, ["대기 중 문장입니다. 하나"]);
    expect(t.svc.translationRunning()).toBe(1);
    expect(t.translations().map((x) => bodyOf(x.input).lines.map((l) => l.id))).toEqual([["1.0"]]);
    gated = false;
    releaseGate("a300-pending");
    await t.svc.translationIdle();
    // r2 (PR #302): every confirmed batch of the meeting before it — those started in the same pass too.
    const ids = t.translations().map((x) => bodyOf(x.input).lines[0]!.id);
    expect(ids).toEqual(["1.0", "2.0", "2.1", "3.0", "0.0"]);
    // In order (PR #302 r6): every confirmed line before it has its translation; 3.1 (held) is passed over — its own
    // comes only after a commit, which withdraws this one first.
    expect(t.provisional(id)?.translation).toBe("[en] 대기 중 문장입니다.");
  });

  it("RP1: a provisional translation longer than the page shows is never shown (never cut beside the provisional text)", async () => {
    register("VALP300REST");
    const sentence = `${Array.from({ length: 100 }, (_, i) => `안건${i}`).join(" ")} 끝입니다.`;
    const long = `${"나".repeat(100)}300REST${"다".repeat(1993)}`;
    const t = await setup({ hook: (x) => answerWith(x, long) });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.results(m, 1, 3, [`${sentence} 끝`], [`${sentence} 끝`]);
    expect(bodyOf(t.translations()[0]!.input).lines[0]!.text).toBe(sentence);
    // Longer than the page shows: never shown (it would be cut beside the provisional text's end).
    expect(t.provisional(id)!.translation).toBeUndefined();
    expect(JSON.stringify(t.svc.snapshot(id, { provisional: true }))).not.toContain("300REST");
  });
});

describe("PR #302 r4 (A)", () => {
  it("P2: an answer hidden because its window turned dirty is discarded for good — it never comes back without a new call", async () => {
    register("DIRTYV4LUE");
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["회의를 시작합니다. 오늘"], ["회의를 시작합니다. 오늘 안건"]);
    expect(t.provisional(id)?.translation).toBe("[en] 회의를 시작합니다.");
    // The value in the provisional text now: the window is dirty — at this read the answer is discarded.
    at = await t.results(m, 1, at, ["회의를 시작합니다. 오늘 DIRTYV4LUE"]);
    expect(t.provisional(id)?.translation).toBeUndefined();
    // Clean again: the same sentence is not shown again, nor asked again.
    await t.results(m, 1, at, ["회의를 시작합니다. 오늘 안건은"]);
    expect(t.provisional(id)?.translation).toBeUndefined();
    expect(t.translations()).toHaveLength(1);
  });
});

describe("PR #302 r5 (A)", () => {
  /**
   * The page beside the provisional text: piece 1's line (no translation of its own — early off) given, or not, a
   * translation ending in `ZQ30` — with the provisional text's `0VAL` it makes the registered value (RQ2: the page's
   * own masking finds it whole across them).
   */
  async function neighbour(t: T, m: CreateMeetingResponse) {
    register("ZQ300VAL");
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const tr = (t.svc as unknown as { translator: MeetingTranslator }).translator;
    const original = tr.display.bind(tr);
    let marked = false;
    vi.spyOn(tr, "display").mockImplementation((mm, lines) => {
      const out = original(mm, lines);
      if (marked) out.set("1.0", { lang: "en", text: "번역 ZQ30" });
      return out;
    });
    return (v: boolean) => {
      marked = v;
    };
  }
  const SENT = "0VAL 기준 문장입니다.";

  it("each result judged beside its own neighbours of its moment: dirty → clean → clean — no call until the third", async () => {
    const t = await setup({});
    const m = await t.make({ targetLang: "en" });
    const marked = await neighbour(t, m);
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    marked(true);
    let at = await t.results(m, 2, 3, [`${SENT} 하나`]);
    marked(false);
    at = await t.results(m, 2, at, [`${SENT} 하나`]);
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
    await t.results(m, 2, at, [`${SENT} 하나`]);
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(1);
  });
  it("the page read again once the session is open: the neighbour turned dirty meanwhile — nothing sent", async () => {
    const t = await setup({});
    const m = await t.make({ targetLang: "en" });
    const marked = await neighbour(t, m);
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    const original = t.rt.start.bind(t.rt);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      if (ctx.model === MEETING_TRANSLATION_MODEL) {
        started.resolve();
        await gate.promise;
      }
      return original(ctx);
    });
    const at = await t.results(m, 2, 3, [`${SENT} 하나`]);
    await t.adopt(m, 2, at, [`${SENT} 하나`]);
    await started.promise;
    marked(true);
    gate.resolve();
    await t.svc.translationIdle();
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
  });
  it("a value found at adoption touching what it translated, no read between: the answer shown before is discarded for good there", async () => {
    register("DIRTYV4LUE");
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["기준 문장입니다. 하나"], ["기준 문장입니다. 하나"]);
    expect(t.provisional(m.conversation.id)?.translation).toBeDefined();
    // The provisional text now holds the value (masked on the page — not as it was said): no read meanwhile.
    at = await t.results(m, 1, at, ["기준 문장입니다. 하나 DIRTYV4LUE"]);
    await t.results(m, 1, at, ["기준 문장입니다. 하나"]);
    expect(t.translations()).toHaveLength(1);
    expect(t.provisional(m.conversation.id)?.translation).toBeUndefined();
  });
  it("an answer longer than the page shows: not shown, logged as failed, the same sentences never asked again", async () => {
    const sentence = Array.from({ length: 100 }, (_, i) => `안건${i}`).join(" ") + " 끝입니다.";
    const t = await setup({ hook: (x) => answerWith(x, "나".repeat(2050)) });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    const same = [`${sentence} 다음`];
    const at = await t.results(m, 1, 3, same, same);
    expect(t.provisional(id)?.translation).toBeUndefined();
    const logs = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meeting.translation_live"'));
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('"meetingCode":"meeting_translation_failed"');
    await t.results(m, 1, at, same);
    expect(t.translations()).toHaveLength(1);
  });
});

describe("PR #302 r6 (A)", () => {
  it("RQ2: a beginning of a value (only as the turn writes it) from the last line's end through the sentence to send, the page ending there — nothing sent", async () => {
    register('q\\"Z9.ABCD');
    const t = await setup({ script: { texts: { 100: `${"가".repeat(140)} q` } } });
    const m = await t.make({ targetLang: "en" });
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    // Both results end with the sentence: the page ends in the value's beginning, the sentence in it.
    const at = await t.adopt(m, 2, 3, ['"Z9.']);
    await t.adopt(m, 2, at, ['"Z9.']);
    await t.svc.translationIdle();
    expect(t.translations()).toHaveLength(0);
  });

  it("in order: the provisional translation waits while a confirmed line before it is still to get its translation (tried again later) — logged at its receipt", async () => {
    let fail = true;
    const t = await setup({
      script: { texts: { 100: "가".repeat(150), 200: "나".repeat(150) } },
      limits: { backoffMs: 60_000 },
      hook: (x) =>
        fail && bodyOf(x).lines.some((l) => l.id === "1.0")
          ? [{ text: JSON.stringify({ translations: [] }) }]
          : undefined,
    });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    await t.svc.translationIdle();
    await t.speak(m, 3, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    const at = await t.adopt(m, 3, 3, ["다음 문장입니다. 처음"]);
    await t.adopt(m, 3, at, ["다음 문장입니다. 처음이죠"]);
    await t.svc.translationIdle();
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]?.id)).toContain("0.0");
    expect(t.provisional(id)?.translation).toBeUndefined();
    // A6 (RQ2): logged once, at its answer's receipt (the reception delay) — not when it is shown.
    const live = () =>
      t.log
        .join("")
        .split("\n")
        .filter((l) => l.includes('"meetingLive":"provisional"'));
    expect(live()).toHaveLength(1);
    fail = false;
    t.clock.t += 120_000;
    t.svc.wake();
    await t.svc.translationIdle();
    expect(t.provisional(id)?.translation).toBe("[en] 다음 문장입니다.");
    expect(live()).toHaveLength(1);
    expect(live()[0]).not.toContain("meetingCode");
  });
});

describe("PR #302 r7 (A)", () => {
  it("a sentence begun before what both results recognized (the ASR window moved): its tail is never sent alone", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.speak(m, 1, 3, 2);
    t.live.st.next = () => [{ text: "납품 계약의 총금액은", start: 0 }];
    await t.tick();
    await t.speak(m, 1, 5, 25);
    await t.speak(m, 2, 0, 5);
    t.live.st.next = () => [{ text: "천만 원입니다. 다음", start: 1 }];
    await t.tick();
    await t.speak(m, 2, 5, 1);
    t.live.st.next = () => [{ text: "천만 원입니다. 다음은", start: 1 }];
    await t.tick();
    expect(t.provisional(m.conversation.id)?.text).toContain("납품 계약의 총금액은 천만 원입니다.");
    expect(t.translations()).toEqual([]);
  });

  it("in order: a line still to get its answer (tried again later) before a stored one — the provisional translation waits", async () => {
    const t = await setup({
      script: {
        texts: {
          100: `첫째 ${"가".repeat(140)}`,
          200: `둘째 ${"나".repeat(140)}`,
          300: `셋째 ${"다".repeat(140)}`,
        },
      },
      limits: { backoffMs: 60_000 },
      // 1.0 left out of every answer (tried again later — its next try a minute away); the others answered.
      hook: (x) => [
        {
          text: JSON.stringify({
            translations: bodyOf(x)
              .lines.filter((l) => l.id !== "1.0")
              .map((l) => ({ id: l.id, text: `[en] ${l.text}` })),
          }),
        },
      ],
    });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    for (const seq of [1, 2, 3]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
      await t.svc.translationIdle();
    }
    const tr = (await t.transcript(id)).pieces.map((p) => p.segments[0]!.translation);
    expect(tr[0]).toEqual({ lang: "en", state: "pending" });
    expect(tr[1]).toHaveProperty("text");
    await t.speak(m, 4, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    const at = await t.adopt(m, 4, 3, ["대기 문장입니다. 다"]);
    await t.adopt(m, 4, at, ["대기 문장입니다. 다음"]);
    await t.svc.translationIdle();
    expect(t.translations().some((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toBe(true);
    expect(t.provisional(id)?.translation).toBeUndefined();
  });
});

describe("PR #302 r8 (A, RQ2)", () => {
  it("a value from a stored translation before the last line, through it, into the provisional text: nothing of it sent", async () => {
    const last = "나".repeat(127) + "갑";
    const word = "회수표.";
    register(`갑${last}${word}`);
    const t = await setup({
      script: { texts: { 100: "일반 문장", 101: "앞부분", 200: last } },
      hook: (x) => answerWith(x, "번역갑"),
    });
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.svc.translationIdle();
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await t.svc.translationIdle();
    await t.speak(m, 3, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    await t.results(m, 3, 3, [`${word} 다음`], [`${word} 다음은`]);
    expect(t.provisional(m.conversation.id)?.text).not.toContain(word);
    expect(
      t
        .translations()
        .flatMap((x) => bodyOf(x.input).lines)
        .filter((l) => l.id === "0.0"),
    ).toEqual([]);
  });

  it("a sentence whose start one result places before the approval, the other after: never sent", async () => {
    const t = await setup();
    const m = await t.make({});
    await warm(t, m);
    const sentence = "승인 전 발언입니다.";
    const at = await t.results(m, 1, 3, [{ text: sentence, start: 4 }], [{ text: sentence, start: 6.4 }]);
    expect(t.provisional(m.conversation.id)?.text).toBe(sentence);
    const on = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${m.conversation.id}/translation`, {
      targetLang: "en",
    });
    expect(on.statusCode).toBe(200);
    await t.results(m, 1, at, [{ text: sentence, start: at - 0.4 }], [{ text: sentence, start: at + 0.1 }]);
    expect(t.translations().flatMap((x) => bodyOf(x.input).lines)).toEqual([]);
  });

  it("a hidden provisional translation (waiting its turn) is not the page's last cell: a value's first character ending the provisional text holds the next sentence", async () => {
    register("챙겨두는합성표식입니다");
    const t = await setup({
      script: { texts: { 100: "가".repeat(150), 200: "나".repeat(150) } },
      limits: { backoffMs: 60_000 },
      hook: (x) =>
        bodyOf(x).lines.some((l) => l.id === "1.0")
          ? [{ text: JSON.stringify({ translations: [] }) }]
          : answerWith(x, "번역 끝"),
    });
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    await t.svc.translationIdle();
    await t.speak(m, 3, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    let at = await t.adopt(m, 3, 3, ["첫 문장. 다음"]);
    at = await t.adopt(m, 3, at, ["첫 문장. 다음은"]);
    await t.svc.translationIdle();
    at = await t.adopt(m, 3, at, ["첫 문장. 다음 문장. 챙"]);
    await t.adopt(m, 3, at, ["첫 문장. 다음 문장. 챙"]);
    await t.svc.translationIdle();
    expect(t.provisional(m.conversation.id)?.translation).toBeUndefined();
    expect(
      t
        .translations()
        .flatMap((x) => bodyOf(x.input).lines)
        .filter((l) => l.id === "0.0"),
    ).toHaveLength(1);
  });
  it("RQ2: only a value's first character at the page's end (past what it translated): kept hidden, shown again once the page is clean — no new call", async () => {
    register("챙겨두는합성표식입니다");
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["회의를 시작합니다. 오늘"], ["회의를 시작합니다. 오늘 안건"]);
    expect(t.provisional(id)?.translation).toBe("[en] 회의를 시작합니다.");
    at = await t.results(m, 1, at, ["회의를 시작합니다. 오늘 챙"]);
    expect(t.provisional(id)?.translation).toBeUndefined();
    await t.results(m, 1, at, ["회의를 시작합니다. 오늘 안건은"]);
    expect(t.provisional(id)?.translation).toBe("[en] 회의를 시작합니다.");
    expect(t.translations()).toHaveLength(1);
  });

  it("RQ2: an answer holding a known value whole: discarded at its receipt — logged then with a fixed code, never shown", async () => {
    register("BETA300X");
    const t = await setup({ hook: (x) => answerWith(x, "BETA300X 정리.") });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.results(m, 1, 3, ["안건을 정리합니다. 다음"], ["안건을 정리합니다. 다음은"]);
    expect(t.translations()).toHaveLength(1);
    const logged = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meetingLive":"provisional"'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('"meetingCode":"meeting_translation_failed"');
    expect(JSON.stringify(t.svc.snapshot(id, { provisional: true }))).not.toContain("BETA300X");
  });
});

describe("PR #302 r9", () => {
  it("A (P1-3): a beginning of a value (only as the turn writes it) from the last line's end through the sentence to send, the speech going on after it — nothing sent", async () => {
    register('q\\"Z9.ABCD');
    const t = await setup({ script: { texts: { 100: `${"가".repeat(140)} q` } } });
    const m = await t.make({ targetLang: "en" });
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    const at = await t.adopt(m, 2, 3, ['"Z9. 다']);
    await t.adopt(m, 2, at, ['"Z9. 다음']);
    await t.svc.translationIdle();
    expect(t.translations()).toHaveLength(0);
  });

  it("A (P2-1): an answer received while only a value's first character ends the page (past what it translated): kept hidden, shown once the page is clean — no new call", async () => {
    register("챙겨두는합성표식입니다");
    let gated = true;
    const t = await setup({ hook: (x) => (gated ? withGate(x, "a300-r9-hold") : undefined) });
    closers.push(async () => releaseGate("a300-r9-hold"));
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.adopt(m, 1, 3, ["회의 시작. 오늘"]);
    at = await t.adopt(m, 1, at, ["회의 시작. 오늘 안건"]);
    await vi.waitFor(() => expect(t.translations()).toHaveLength(1));
    at = await t.adopt(m, 1, at, ["회의 시작. 오늘 챙"]);
    gated = false;
    releaseGate("a300-r9-hold");
    await t.svc.translationIdle();
    expect(t.provisional(id)?.translation).toBeUndefined();
    await t.results(m, 1, at, ["회의 시작. 오늘 안건"], ["회의 시작. 오늘 안건은"]);
    expect(t.provisional(id)?.translation).toBe("[en] 회의 시작.");
    expect(t.translations()).toHaveLength(1);
  });
});

describe("PR #302 r10 (A)", () => {
  /** Piece 1's line given (or not) a translation ending in `q` right before the provisional text. */
  async function beside(t: T, m: CreateMeetingResponse) {
    register('q\\"Z9.ABCD');
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const tr = (t.svc as unknown as { translator: MeetingTranslator }).translator;
    const original = tr.display.bind(tr);
    let marked = false;
    vi.spyOn(tr, "display").mockImplementation((mm, lines) => {
      const out = original(mm, lines);
      if (marked) out.set("1.0", { lang: "en", text: "번역 q" });
      return out;
    });
    return (v: boolean) => {
      marked = v;
    };
  }

  it("P1: each adoption's judgment kept per sentence span — a span the first result's page refused is never sent, though the second's allows it", async () => {
    const t = await setup({});
    const m = await t.make({ targetLang: "en" });
    const marked = await beside(t, m);
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    t.svc.liveTick();
    await t.svc.idle();
    // The first result: `"Z9.` joins `q` before it into a value's beginning (as the turn writes it); its later
    // sentence does not end in one.
    marked(true);
    const at = await t.results(m, 2, 3, ['"Z9. 다른 문장. 더']);
    // The neighbour changes; the second result agrees on `"Z9.` only.
    marked(false);
    await t.results(m, 2, at, ['"Z9. 바뀐 뒷말']);
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
  });

  it("P2: held at its send (only a beginning of a value at the page's end once the session opened): not marked failed — the same sentence goes with the next adoption", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    // The page's check at the send answers `hold` once (the page's end then a value's beginning).
    const svc = t.svc as unknown as { fastCheck(id: string, c: object): string };
    const check = svc.fastCheck.bind(svc);
    let holdNext = false;
    vi.spyOn(svc, "fastCheck").mockImplementation((cid, c) => {
      if (!holdNext) return check(cid, c);
      holdNext = false;
      return "hold";
    });
    const original = t.rt.start.bind(t.rt);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let first = true;
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      if (ctx.model === MEETING_TRANSLATION_MODEL && first) {
        first = false;
        started.resolve();
        await gate.promise;
      }
      return original(ctx);
    });
    let at = await t.results(m, 1, 3, ["회의 시작. 오늘"]);
    at = await t.adopt(m, 1, at, ["회의 시작. 오늘 안건"]);
    await started.promise;
    holdNext = true;
    gate.resolve();
    await t.svc.translationIdle();
    expect(t.translations()).toHaveLength(0);
    // The next adoptions agree on the same sentence again: sent now.
    await t.results(m, 1, at, ["회의 시작. 오늘 안건은"], ["회의 시작. 오늘 안건은 무엇"]);
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual(["회의 시작."]);
    expect(t.provisional(id)?.translation).toBe("[en] 회의 시작.");
  });
});

describe("PR #302 r11 (A)", () => {
  it("P1: a held line's translation still to come, the answer beginning with a value's end (8 characters on): kept hidden — the confirmed path masks the two together", async () => {
    register("NORTHNORTHPOINT");
    const text = "다음 지점입니다.";
    const t = await setup({
      script: { texts: { 100: "앞선 방향.", 101: text, 200: "다른 안건.", 201: "마지막 안건." } },
      hook: (x) => answerLines(x, { "0.0": "NORTHPOINT 다음", "1.0": "NORTH", "2.0": "NORTHPOINT 다음" }),
    });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.svc.translationIdle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.results(m, 2, 3, [`${text} 오늘`], [`${text} 오늘은`]);
    // Sent (its words clean), its answer begins with the value's last 10 characters while 1.0 (held) awaits its own.
    expect(t.translations().some((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toBe(true);
    expect(JSON.stringify(t.svc.snapshot(id, { provisional: true }))).not.toContain("NORTHPOINT");
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await t.finish(m, 2);
    await t.settle(id);
    t.svc.wake();
    await t.svc.translationIdle();
    // Confirmed together: masked as one text.
    expect(JSON.stringify(await t.transcript(id))).not.toContain("NORTHPOINT");
    expect(JSON.stringify(storedRows(t, id))).not.toContain("NORTHPOINT");
  });

  it.each([
    [
      "an encoding's alphabet at its start (the rest of `\\u{0000e9}` — r15 user decision)",
      "e9}ABCDEFGH 다음",
      false,
    ],
    ["a plain English sentence", "Next point is here.", true],
    ["a plain Korean sentence", "다음 지점입니다 끝.", true],
  ])("r15: after a held line only, an answer with %s — shown: %s", async (_what, answer, shown) => {
    const text = "다음 지점입니다.";
    const t = await setup({
      script: { texts: { 100: "앞선 방향.", 101: text } },
      hook: (x) => answerLines(x, { "0.0": answer, "1.0": "Held line." }),
    });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.svc.translationIdle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.results(m, 2, 3, [`${text} 오늘`], [`${text} 오늘은`]);
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(1);
    expect(t.provisional(id)?.translation).toBe(shown ? answer : undefined);
  });

  it("P2: a span wider than the one the result before judged (its start moved back by a commit): not sent at that adoption — at the next", async () => {
    const t = await setup({ script: { texts: { 100: "확정 앞줄." } } });
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.tick();
    const first = "첫 문장.";
    const both = `${first} 둘째 문장.`;
    let at = await t.results(m, 2, 3, [`${first} 다`], [`${first} 다음`]);
    expect(t.provisional(id)?.translation).toBe(`[en] ${first}`);
    at = await t.results(m, 2, at, [`${both} 초안`]);
    // A commit withdraws what was translated: the next span starts at the first sentence again.
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.svc.translationIdle();
    const sent = () =>
      t
        .translations()
        .flatMap((x) => bodyOf(x.input).lines)
        .filter((l) => l.id === "0.0" && l.text === both);
    at = await t.results(m, 2, at, [`${both} 수정`]);
    expect(sent()).toHaveLength(0);
    await t.results(m, 2, at, [`${both} 수정본`]);
    expect(sent()).toHaveLength(1);
  });

  it("P2: a value whole only as the stream writes it in the held words right before the provisional text: nothing sent", async () => {
    const t = await setup({ script: { texts: { 100: '일정 q"Z9ABCDE 종료' } } });
    register('q\\"Z9ABCDE');
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.results(m, 2, 3, ["회의 시작. 오늘"], ["회의 시작. 오늘은"]);
    expect(
      JSON.stringify(t.svc.snapshot(m.conversation.id, { provisional: true })!.transcript.liveTail),
    ).toContain('q\\"Z9ABCDE');
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
  });

  it("P2: RF2 'not now' (the model's policy) once the session opened: not a failure — the same sentence goes once it passes", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    const policy = (efforts: "all" | []) =>
      t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/runtime-policies`, {
        items: [
          {
            runtime: "claude-code",
            allowed: true,
            models: "all",
            efforts,
            allowPersonal: true,
            allowShared: true,
          },
        ],
      });
    const original = t.rt.start.bind(t.rt);
    const began = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let first = true;
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      if (ctx.model === MEETING_TRANSLATION_MODEL && first) {
        first = false;
        began.resolve();
        await gate.promise;
      }
      return original(ctx);
    });
    let at = await t.adopt(m, 1, 3, ["회의 시작. 오늘"]);
    at = await t.adopt(m, 1, at, ["회의 시작. 오늘 안건"]);
    await began.promise;
    expect((await policy([])).statusCode).toBe(200);
    gate.resolve();
    await t.svc.translationIdle();
    expect(t.translations()).toHaveLength(0);
    expect((await policy("all")).statusCode).toBe(200);
    await t.results(m, 1, at, ["회의 시작. 오늘 재개"], ["회의 시작. 오늘 재개 중"]);
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual(["회의 시작."]);
  });

  it("P2: a confirmed answer's write tried again on a pass: no provisional call on that pass — the rest of the confirmed work goes first (on the next passes, as #287)", async () => {
    const t = await setup({
      concurrent: 1,
      limits: { lines: 1, backoffMs: 60_000 },
      script: {
        texts: {
          100: "가".repeat(150),
          101: "나".repeat(150),
          200: "다".repeat(150),
          201: "라".repeat(150),
          300: "마".repeat(150),
        },
      },
    });
    const m = await t.make({ targetLang: "en" });
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r11_fail BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'write unavailable'); END",
    );
    for (const seq of [1, 2, 3]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    await t.svc.translationIdle();
    await t.speak(m, 4, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.tick();
    await t.results(m, 4, 3, ["예정 문장. 내일"], ["예정 문장. 내일은"]);
    const ids = () => t.translations().map((x) => bodyOf(x.input).lines[0]?.id);
    expect(ids()).toEqual(["1.0"]);
    t.db.$client.exec("DROP TRIGGER r11_fail");
    t.clock.t += 120_000;
    // The pass that writes it again: no provisional call; the next passes send the rest of the confirmed lines first.
    await t.svc.translationIdle();
    expect(ids()).toEqual(["1.0"]);
    for (let k = 0; k < 6; k++) {
      t.svc.wake();
      await t.svc.translationIdle();
    }
    expect(ids()).toEqual(["1.0", "2.0", "2.1", "3.0", "0.0"]);
  });

  it("P3: the reception delay ends when the answer's stream does (the session's clean-up after it not counted)", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    const original = t.rt.start.bind(t.rt);
    let launched = 0;
    let closing = 0;
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      const s = await original(ctx);
      if (ctx.model !== MEETING_TRANSLATION_MODEL) return s;
      launched = t.clock.t;
      return {
        ...s,
        close: async () => {
          closing = t.clock.t;
          t.clock.t += 1800;
          await s.close();
        },
      };
    });
    await t.results(m, 1, 3, ["안건입니다. 하"], ["안건입니다. 하나"]);
    const log = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meeting.translation_live"'))
      .map((l) => JSON.parse(l) as { durationMs: number });
    expect(log).toHaveLength(1);
    expect(log[0]!.durationMs).toBeLessThanOrEqual(closing - launched);
  });
});

describe("PR #302 r12 (A)", () => {
  it("P2: the held words right before the provisional text holding a value whole (masked on the page already): nothing sent", async () => {
    register("ZQ7NEIGHBOR");
    const t = await setup({ script: { texts: { 100: "일정 ZQ7NEIGHBOR 종료" } } });
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.results(m, 2, 3, ["회의 시작. 오늘"], ["회의 시작. 오늘은"]);
    expect(
      JSON.stringify(t.svc.snapshot(m.conversation.id, { provisional: true })!.transcript.liveTail),
    ).toContain("[숨김]");
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
  });

  it("P2: the effort it was given not allowed for a while once the session opened: not a failure — the same sentence goes later", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    const policy = (efforts: "all" | string[]) =>
      t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/runtime-policies`, {
        items: [
          {
            runtime: "claude-code",
            allowed: true,
            models: "all",
            efforts,
            allowPersonal: true,
            allowShared: true,
          },
        ],
      });
    const original = t.rt.start.bind(t.rt);
    const began = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let first = true;
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      if (ctx.model === MEETING_TRANSLATION_MODEL && first) {
        first = false;
        began.resolve();
        await gate.promise;
      }
      return original(ctx);
    });
    let at = await t.adopt(m, 1, 3, ["회의 시작. 오늘"]);
    at = await t.adopt(m, 1, at, ["회의 시작. 오늘 안건"]);
    await began.promise;
    // Its effort (low) not allowed now; another one is.
    expect((await policy(["medium"])).statusCode).toBe(200);
    gate.resolve();
    await t.svc.translationIdle();
    expect(t.translations()).toHaveLength(0);
    expect((await policy("all")).statusCode).toBe(200);
    await t.results(m, 1, at, ["회의 시작. 오늘 재개"], ["회의 시작. 오늘 재개 중"]);
    expect(t.translations().map((x) => bodyOf(x.input).lines[0]!.text)).toEqual(["회의 시작."]);
  });

  it("P3: an exception after the answer's receipt: logged with the reception delay too (the session's clean-up not counted)", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    const original = t.rt.start.bind(t.rt);
    let launched = 0;
    let closing = 0;
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      const s = await original(ctx);
      if (ctx.model !== MEETING_TRANSLATION_MODEL) return s;
      launched = t.clock.t;
      return {
        ...s,
        close: async () => {
          closing = t.clock.t;
          t.clock.t += 1800;
          await s.close();
        },
      };
    });
    // The page's check with the answer in its slot throws.
    const svc = t.svc as unknown as { fastCheck(id: string, c: { translation?: string }): string };
    const check = svc.fastCheck.bind(svc);
    vi.spyOn(svc, "fastCheck").mockImplementation((id, c) => {
      if (c.translation) throw new Error("synthetic check failure");
      return check(id, c);
    });
    await t.results(m, 1, 3, ["안건입니다. 하"], ["안건입니다. 하나"]);
    const log = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meeting.translation_live"'))
      .map((l) => JSON.parse(l) as { durationMs: number; meetingCode?: string });
    expect(log).toHaveLength(1);
    expect(log[0]!.meetingCode).toBe("meeting_translation_failed");
    expect(log[0]!.durationMs).toBeLessThanOrEqual(closing - launched);
  });
});

describe("PR #302 r13 (A)", () => {
  it("P2: a masking range from a line's stored words into its held words right before the provisional text (the marker only in the stored ones): nothing sent", async () => {
    register("ZQ7BOUNDARYVALUE");
    // The last 128 characters are held: the value crosses from the stored words into them.
    const line = `${"가".repeat(30)} ZQ7BOUNDARYVALUE ${"나".repeat(120)}`;
    const t = await setup({ script: { texts: { 100: line } } });
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    await t.speak(m, 2, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.results(m, 2, 3, ["회의 시작. 오늘"], ["회의 시작. 오늘은"]);
    const tr = t.svc.snapshot(m.conversation.id, { provisional: true })!.transcript;
    expect(JSON.stringify(tr.pieces)).toContain("[숨김]");
    expect(JSON.stringify(tr.liveTail)).not.toContain("[숨김]");
    expect(JSON.stringify(tr.liveTail)).not.toContain("VALUE");
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
  });

  it("P2: a display-order masking range from the line before's translation into the held words right before the provisional text: nothing sent", async () => {
    register("ZQ7DISPLAYVAL");
    // Line 2 is all held (128 code units); line 1 stored and translated, its translation ending with the value's start.
    const line2 = `PLAYVAL ${"나".repeat(120)}`;
    expect(line2).toHaveLength(128);
    const t = await setup({
      script: { texts: { 100: `첫 안건 ${"가".repeat(100)}`, 200: line2 } },
      hook: (x) =>
        bodyOf(x).lines.some((l) => l.id === "1.0") ? answerWith(x, "Summary ZQ7DIS") : undefined,
    });
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.upload(m, 2, piece(SPEECH(200)));
    await t.idle();
    await t.speak(m, 3, 0, 3);
    t.live.st.next = () => ["준비"];
    await t.tick();
    await t.results(m, 3, 3, ["회의 시작. 오늘"], ["회의 시작. 오늘은"]);
    const tr = t.svc.snapshot(m.conversation.id, { provisional: true })!.transcript;
    expect(JSON.stringify(tr.pieces)).toContain("Summary [숨김]");
    expect(JSON.stringify(tr.liveTail)).not.toContain("PLAYVAL");
    expect(JSON.stringify(tr.liveTail)).not.toContain("[숨김]");
    expect(t.translations().filter((x) => bodyOf(x.input).lines[0]!.id === "0.0")).toHaveLength(0);
  });

  it("r16 P1: the meeting's state unread at the last check after the session opened (the page without its provisional slot): never clean — nothing sent", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    const svc = t.svc as unknown as {
      fastCheck(id: string, c: unknown): string;
      get(id: string): unknown;
    };
    const check = svc.fastCheck.bind(svc);
    const original = t.rt.start.bind(t.rt);
    let injected = false;
    let verdict: string | undefined;
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      const s = await original(ctx);
      if (ctx.model === MEETING_TRANSLATION_MODEL)
        vi.spyOn(svc, "fastCheck").mockImplementationOnce((id, c) => {
          vi.spyOn(svc, "get").mockImplementationOnce(() => {
            injected = true;
            throw new Error("synthetic temporary read error");
          });
          return (verdict = check(id, c));
        });
      return s;
    });
    await t.results(m, 1, 3, ["공개 안건입니다. 오늘"], ["공개 안건입니다. 오늘은"]);
    expect(injected).toBe(true);
    expect(verdict).toBe("unread");
    expect(t.translations()).toHaveLength(0);
  });

  it("r17 P2: the page unread at an adoption while the first provisional session is still opening (no answer yet): its call stopped — nothing sent or shown", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    const began = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const open = t.rt.start.bind(t.rt);
    vi.spyOn(t.rt, "start").mockImplementation(async (ctx) => {
      if (ctx.model === MEETING_TRANSLATION_MODEL) {
        began.resolve();
        await gate.promise;
      }
      return open(ctx);
    });
    let at = await t.adopt(m, 1, 3, ["첫 문장입니다. 다음"]);
    at = await t.adopt(m, 1, at, ["첫 문장입니다. 다음은"]);
    await began.promise;
    const svc = t.svc as unknown as {
      translator: { live: Map<string, { job?: { abort: AbortController; done: Promise<unknown> } }> };
      readTranscript(...a: unknown[]): unknown;
    };
    const tr = svc.translator as unknown as { liveAdopted(id: string): void } & typeof svc.translator;
    const job = tr.live.get(id)!.job!;
    const adopt = tr.liveAdopted.bind(tr);
    const read = svc.readTranscript.bind(svc);
    let faults = 0;
    vi.spyOn(tr, "liveAdopted").mockImplementationOnce((x: string) => {
      const spy = vi.spyOn(svc, "readTranscript").mockImplementation((...a: unknown[]) => {
        if ((a[2] as { check?: unknown } | undefined)?.check && faults === 0) {
          faults++;
          throw new Error("synthetic page read error");
        }
        return read(...a);
      });
      try {
        return adopt(x);
      } finally {
        spy.mockRestore();
      }
    });
    try {
      await t.adopt(m, 1, at, ["첫 문장입니다. 다음은 다시"]);
    } finally {
      gate.resolve();
    }
    await job.done;
    expect(faults).toBe(1);
    expect(job.abort.signal.aborted).toBe(true);
    expect(t.translations()).toHaveLength(0);
    expect(t.provisional(id)?.translation).toBeUndefined();
  });

  it("r15 P2: an answer shown, then an adoption that cannot be judged (its targets read throws): the answer withdrawn — not shown again without a new call", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    const id = m.conversation.id;
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["계획입니다. 오늘"], ["계획입니다. 오늘 다시"]);
    expect(t.provisional(id)?.translation).toBe("[en] 계획입니다.");
    const tr = (
      t.svc as unknown as { translator: { liveAdopted(id: string): void; targets(...a: unknown[]): unknown } }
    ).translator;
    const adopt = tr.liveAdopted.bind(tr);
    vi.spyOn(tr, "liveAdopted").mockImplementationOnce((x: string) => {
      vi.spyOn(tr, "targets").mockImplementationOnce(() => {
        throw new Error("synthetic read error");
      });
      return adopt(x);
    });
    // No read of the page in between (a read would withdraw it on its own).
    at = await t.results(m, 1, at, ["예산입니다. 내일"]);
    await t.results(m, 1, at, ["계획입니다. 오늘 다시"]);
    expect(t.translations()).toHaveLength(1);
    expect(t.provisional(id)?.translation).toBeUndefined();
  });

  it("r14 P2: an adoption whose targets read throws (before its source is read): no pair across it — nothing sent", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["계획입니다. 오늘"]);
    const tr = (
      t.svc as unknown as { translator: { liveAdopted(id: string): void; targets(...a: unknown[]): unknown } }
    ).translator;
    const adopt = tr.liveAdopted.bind(tr);
    let failed = false;
    vi.spyOn(tr, "liveAdopted").mockImplementationOnce((id: string) => {
      vi.spyOn(tr, "targets").mockImplementationOnce(() => {
        failed = true;
        throw new Error("synthetic boundary read failure");
      });
      return adopt(id);
    });
    at = await t.results(m, 1, at, ["예산입니다. 내일"]);
    expect(failed).toBe(true);
    await t.results(m, 1, at, ["계획입니다. 오늘 다시"]);
    expect(t.translations()).toEqual([]);
  });

  it("P2: an adoption whose page check throws: the results on its two sides are no pair — nothing sent", async () => {
    const t = await setup();
    const m = await t.make({ targetLang: "en" });
    await warm(t, m);
    let at = await t.results(m, 1, 3, ["계획입니다. 오늘"]);
    const svc = t.svc as unknown as { fastCheck(id: string, c: unknown): string };
    vi.spyOn(svc, "fastCheck").mockImplementationOnce(() => {
      throw new Error("synthetic read failure");
    });
    at = await t.results(m, 1, at, ["예산입니다. 내일"]);
    await t.results(m, 1, at, ["계획입니다. 오늘 다시"]);
    expect(t.translations()).toEqual([]);
  });
});

describe("RP1, RQ2: the provisional translation's checks", () => {
  const fields = (f: string[]) => fieldsClean(f, knownSecrets);
  const judge = (texts: string[], marks: ([number, number] | undefined)[]) =>
    judgeCells(texts, marks, knownSecrets);

  it("a field: no value whole or begun (a prefix of any length at its end) — raw and serialized", () => {
    register("ZZFULL3001");
    expect(fields(["앞 Z"])).toBe(false);
    expect(fields(["앞 문장."])).toBe(true);
    register('q\\"Q30000x');
    expect(fields(['값 q"Q30000x 끝'])).toBe(false);
    expect(fields(['값 q"'])).toBe(false);
    expect(fields(["[숨김] 뒤"])).toBe(false);
  });

  it("r14 P2: a value made only by the cells as JSON writes them, the match ending inside the cell beside what is marked — dirty", () => {
    register('q\\"Q30000x');
    const texts = ["값 q", '"Q30000x 끝', "회의 시작."];
    expect(knownMasks(texts.join(""), { all: true, tail: true, registry: knownSecrets })).toEqual([]);
    expect(judge(texts, [undefined, undefined, [0, 6]])).toBe("dirty");
    // Not beside it: as before.
    expect(judge([...texts, "다른 줄"], [undefined, undefined, undefined, [0, 4]])).toBe("clean");
  });

  it.each([
    ["a `\\u{…}` with leading zeros split inside", "caféBUDGETVALUE1", "caf\\u{0000", "e9}BUDGETVALUE1 끝"],
    [
      "hex percent-encoded before the split, plain after",
      "HEXVALUE12345678",
      [...Buffer.from("HEXV").toString("hex")].map((c) => `%${c.charCodeAt(0).toString(16)}`).join(""),
      `${Buffer.from("ALUE12345678").toString("hex")} 끝`,
    ],
    [
      "base64 percent-encoded before the split, plain after",
      "BASE64VALUE-ABCDEFGHIJKL",
      [...Buffer.from("BASE64VALUE-ABCDEFGHIJKL").toString("base64").slice(0, 8)]
        .map((c) => `%${c.charCodeAt(0).toString(16)}`)
        .join(""),
      `${Buffer.from("BASE64VALUE-ABCDEFGHIJKL").toString("base64").slice(8)} 끝`,
    ],
  ])(
    "r15: %s — the confirmed masking hides the answer's start; the alphabet rule hides it",
    (_what, value, front, answer) => {
      register(value);
      expect(confirmedHides(front, answer)).toBe(true);
      expect(encodedStart(answer)).toBe(true);
    },
  );

  it("r15: the alphabet rule — a plain sentence is not held by it", () => {
    for (const plain of [
      "Meeting starts now.",
      "회의를 시작합니다.",
      "The 2026 plan",
      "A budget of 2026",
      "다음 안건입니다",
    ])
      expect(encodedStart(plain), plain).toBe(false);
    for (const coded of ["0043DEFGHIJ", "%E2%82%AC끝", "\\u0041BCDE", "Zm9vYmFy 끝", "abc-_xyz=="])
      expect(encodedStart(coded), coded).toBe(true);
  });

  const quick = (text: string, bound = 50) => {
    const ms: number[] = [];
    for (let k = 0; k < 7; k++) {
      const t0 = performance.now();
      knownPieceAtStart(text, knownSecrets);
      ms.push(performance.now() - t0);
    }
    expect(ms.sort((a, b) => a - b)[3]!, text).toBeLessThan(bound);
  };

  it("r16 P2: a 16,384-character value, a 2,000-character plain answer alike to it until its end — quick (each character compared counted)", () => {
    register("연".repeat(16_383) + "결");
    quick(`${"연".repeat(1999)}.`);
  });

  it("r17 P2: a 16,384-character value, a 1,998-character answer alike to its hex with a space in its first 8 — quick (each character compared counted)", () => {
    register(`${"!".repeat(16_383)}?`);
    const answer = `21 ${"21".repeat(997)}.`;
    expect(encodedStart(answer)).toBe(false);
    quick(answer);
  });

  it("r15 P2: 16,384 different CJK characters registered, an 8-digit answer — quick (forms and places counted in the work)", () => {
    register(Array.from({ length: 16_384 }, (_, k) => String.fromCodePoint(0x4e00 + k)).join(""));
    quick("20261209");
    quick("20261209 회의");
  });

  it("r15 P2: 65 values of 16,384 characters registered, a plain sentence — quick (each value's index kept while it is registered)", () => {
    for (let v = 0; v < 65; v++) {
      let seed = v + 1;
      register(
        Array.from(
          { length: 16_384 },
          () =>
            "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"[
              ((seed = (seed * 1103515245 + 12345) % 2 ** 31) >>> 16) % 64
            ],
        ).join(""),
      );
    }
    knownPieceAtStart("warm", knownSecrets);
    knownPieceAtStart("The meeting starts now.", knownSecrets);
    quick("The meeting starts now.");
    quick("회의를 시작합니다.");
  });

  it("r14 P2: one check with a 16,384-character value stays quick (the matcher given the value and where to start, no copies)", () => {
    let seed = 7;
    const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const value = Array.from(
      { length: 16_384 },
      () => abc[((seed = (seed * 1103515245 + 12345) % 2 ** 31) >>> 16) % 64],
    ).join("");
    register(value);
    const median = (text: string) => {
      const ms: number[] = [];
      for (let k = 0; k < 7; k++) {
        const t0 = performance.now();
        expect(knownPieceAtStart(text, knownSecrets), `${text} ${knownSecrets.list().length}`).toBe(false);
        ms.push(performance.now() - t0);
      }
      return ms.sort((a, b) => a - b)[3]!;
    };
    for (const text of [
      "The meeting starts now.",
      "A budget of 2026 was set.",
      "회의를 시작합니다.",
      "%20 다음 안건",
      "\\n 다음 안건",
    ])
      expect(median(text), text).toBeLessThan(50);
  });

  it("knownPieceAtStart (r11, r12): a text beginning with a piece of a value (8 characters on) — raw, as JSON writes it, percent-encoded", () => {
    register("NORTHNORTHPOINT");
    expect(knownPieceAtStart("NORTHPOINT 다음", knownSecrets)).toBe(true);
    expect(knownPieceAtStart("THPOINT 다음", knownSecrets)).toBe(false);
    expect(knownPieceAtStart("다음 NORTHPOINT", knownSecrets)).toBe(false);
    register('ab\\"CDEFGHIJ');
    expect(knownPieceAtStart('"CDEFGHIJ 끝', knownSecrets)).toBe(true);
  });

  // The confirmed path's masking of the earlier line's translation and this one (in line order, `tail` on) hides 8 or
  // more characters of the answer: then the answer is held (PR #302 r12 — the two cases of the review).
  const confirmedHides = (front: string, answer: string) =>
    knownMasks(front + answer, { all: true, tail: true, registry: knownSecrets }).some(
      ([a, b]) => Math.min(b, front.length + answer.length) - Math.max(a, front.length) >= 8,
    );
  it.each([
    // [what, the value, the earlier line's translation, the answer]
    ["raw", "NORTHNORTHPOINT", "NORTH", "NORTHPOINT 다음"],
    ["a cut-off value (the answer ends inside it)", "NORTHNORTHPOINTXYZ", "NORTH", "NORTHPOINT"],
    ["partly percent-encoded, a `%` later", "NORTHNORTHPOINT", "NORTH", "NORT%48POINT 다음 50% 증가"],
    ["a JSON escape", 'ab"CDEFGHIJKLMN', 'ab"', "\\u0043DEFGHIJKLMN 끝"],
    ["form encoding (`+` for a space)", "ABCD EFGH IJKL", "ABCD", "+EFGH+IJKL 끝"],
    ["an octal escape", "OCTALVALUE1234", "OCTA", "\\114VALUE1234 끝"],
    ["an escaped percent-encoding", "NORTHNORTHPOINT", "NORTH", "\\u00254EORTHPOINT 끝"],
    ["the answer ending inside an escape", "NORTHNORTHPOINT", "NORTH", "NORTHPO\\u00"],
    ["a percent-encoded JSON escape", 'ab"CDEFGHIJKLMN', 'ab"', "%5Cu0043DEFGHIJKLMN 끝"],
    [
      "UTF-8 hex in groups (spaces taken out, as the scan does)",
      "HEXVALUE12345678",
      Buffer.from("HEXV").toString("hex"),
      `${Buffer.from("ALUE12345678").toString("hex").match(/.{4}/g)!.join(" ")} 끝`,
    ],
    [
      "UTF-8 hex in a mix of cases",
      "HEXVALUE12345678",
      Buffer.from("HEXV").toString("hex"),
      `${Buffer.from("ALUE12345678")
        .toString("hex")
        .replace(/[a-f]/g, (c, k: number) => (k % 2 ? c.toUpperCase() : c))} 끝`,
    ],
    ["r14: split inside a JSON `\\uXXXX`", "abCDEFGHIJKLMN", "ab\\u00", "43DEFGHIJKLMN 끝"],
    ["r14: split right after an escape's backslash", "abCDEFGHIJKLMN", "ab\\", "u0043DEFGHIJKLMN 끝"],
    ["r14: split inside a percent byte", "NORTHNORTHPOINTER", "NORTH%4", "EORTHPOINTER 끝"],
    ["r14: split inside a percent-encoded escape", "abCDEFGHIJKLMN", "ab%5", "Cu0043DEFGHIJKLMN 끝"],
    ["r14: split between a raw surrogate pair's halves", "ab😀CDEFGHIJKL", "ab\ud83d", "\ude00CDEFGHIJKL 끝"],
    ["r14: split inside an escaped surrogate pair", "ab😀CDEFGHIJKL", "ab\\ud83d", "\\ude00CDEFGHIJKL 끝"],
    ["r14: the answer inside one written character (percent bytes)", "abcdefg😀", "abcdefg%F", "0%9F%98%80"],
    [
      "r14: split inside a hex pair",
      "HEXVALUE12345678",
      Buffer.from("HEXVA").toString("hex").slice(0, 9),
      `${Buffer.from("HEXVALUE12345678").toString("hex").slice(9)} 끝`,
    ],
    [
      "r14: split inside a base64 quantum",
      "BASE64VALUE-ABCDEFGHIJKL",
      Buffer.from("BASE64VALUE-ABCDEFGHIJKL").toString("base64").slice(0, 9),
      `${Buffer.from("BASE64VALUE-ABCDEFGHIJKL").toString("base64").slice(9)} 끝`,
    ],
    [
      "base64",
      "BASE64VALUE-ABCDEFGHIJKL",
      Buffer.from("BASE64VALUE-ABCDEFGHIJKL").toString("base64").slice(0, 8),
      `${Buffer.from("BASE64VALUE-ABCDEFGHIJKL").toString("base64").slice(8)} 끝`,
    ],
  ])(
    "r13: %s — the confirmed masking hides 8 characters or more of the answer ⇒ held",
    (_what, value, front, answer) => {
      register(value);
      expect(confirmedHides(front, answer)).toBe(true);
      expect(knownPieceAtStart(answer, knownSecrets)).toBe(true);
    },
  );

  it("r12: a partly percent-encoded piece with a `%` later in the sentence — the confirmed masking hides it, so it is held", () => {
    register("NORTHNORTHPOINT");
    // Partly encoded (one character), a `%` later in the sentence: only its own `%XX` decoded shows the piece.
    const answer = "NORT%48POINT 다음 50% 증가";
    expect(confirmedHides("NORTH", answer)).toBe(true);
    expect(knownPieceAtStart(answer, knownSecrets)).toBe(true);
  });

  it("r14: decided by the confirmed masking itself — a piece it never hides (the value left before its end) is not held", () => {
    register("NORTHNORTHPOINTXYZ");
    expect(confirmedHides("NORTH", "NORTHPOINT 다음")).toBe(false);
    expect(knownPieceAtStart("NORTHPOINT 다음", knownSecrets)).toBe(false);
    expect(knownPieceAtStart("NORTHPOI", knownSecrets)).toBe(true);
    expect(knownPieceAtStart("NORTHPO 다음 안건", knownSecrets)).toBe(false);
    expect(knownPieceAtStart("The meeting starts now.", knownSecrets)).toBe(false);
  });
  it("r12: the earlier line and the answer making a value's start, the answer ending there (a cut-off value) — held", () => {
    register("NORTHNORTHPOINTXYZ");
    expect(confirmedHides("NORTH", "NORTHPOINT")).toBe(true);
    expect(knownPieceAtStart("NORTHPOINT", knownSecrets)).toBe(true);
  });

  it("a lone surrogate escaped as JSON.stringify writes it", () => {
    register("ls\\ud83dZZ9");
    const lone = "ls\ud83d";
    expect(fields([`${lone}ZZ9`])).toBe(false);
    expect(fields([`앞 ${lone}`])).toBe(false);
    expect(fields([`앞 ${lone}뒤`])).toBe(true);
  });

  it("the page's cells: a value touching what is marked — dirty; begun only at the page's end past every mark — hold; else clean (raw and as each cell is written)", () => {
    register("ZZPAGE3008");
    // A value from a cell before the mark into it.
    expect(judge(["앞 ZZPA", "GE3008 문장."], [undefined, [0, 12]])).toBe("dirty");
    // A value only in cells not marked, nor beside the mark: the page masks it; the mark is untouched. Beside it: dirty
    // (PR #302 r11, r14 — as the cell's own check).
    expect(judge(["앞 ZZPAGE3008 끝.", "중간.", "보낼 문장."], [undefined, undefined, [0, 6]])).toBe("clean");
    expect(judge(["앞 ZZPAGE3008 끝.", "보낼 문장."], [undefined, [0, 6]])).toBe("dirty");
    // A beginning at the page's end, past the mark: hold; one reaching back into it: dirty.
    expect(judge(["보낼 문장.", " 다음 ZZ"], [[0, 6], undefined])).toBe("hold");
    expect(judge(["보낼 문장 ZZ"], [[0, 8]])).toBe("dirty");
    // A masked word in what is marked.
    expect(judge(["[숨김] 문장."], [[0, 9]])).toBe("dirty");
    // Begun only once each cell is escaped and joined.
    register('q\\"Q30000y');
    expect(judge(["값 q", '"Q3'], [undefined, [0, 3]])).toBe("dirty");
    expect(judge(["보낼 문장.", "값 q", '"Q3'], [[0, 6], undefined, undefined])).toBe("hold");
  });
});
