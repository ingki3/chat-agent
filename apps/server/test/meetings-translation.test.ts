import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MEETING_TRANSLATION_MODEL,
  meetingLines,
  type CreateMeetingResponse,
  type MeetingTranscript,
  type MeetingView,
} from "@agentlee/shared";
import { RuntimeRegistry, type ModelCapability } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, releaseGate, typedText, type FakeStep } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { readAnswer, translationTurn } from "../src/meetings/translate.js";
import { whisperLanguage, type AudioRunner } from "../src/audio/runner.js";
import { closers, piece, scripted, SPEECH, start, WRITE, type Script } from "./helpers/meeting-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * 회의록 모드 실시간 번역 (#287): confirmed lines (their held words stored) translated by an independent job — Haiku 5.5
 * on the meeting's own Claude connection, its own usage rows — from the masked transcript only; the target changed
 * from the next line on; nothing of the end waits for it; a stop, a deletion, the switch, a registration stop a batch
 * and drop its answer. The runtime is the FakeRuntime (its translation answer: `[<target>] <the line>`), the runner is
 * scripted — never a real model, never the network. Synthetic values only.
 */

type App = Awaited<ReturnType<typeof start>>;

const MODELS: ModelCapability[] = [
  { id: "fake-large", label: "Fake Large", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  {
    id: MEETING_TRANSLATION_MODEL,
    label: "Haiku 5.5",
    efforts: ["low", "medium", "high"],
    defaultEffort: "low",
  },
];

/** A long line (past the 128 held characters), tagged so each is told apart. */
const L = (tag: string) => `${tag} ${"가".repeat(140)}`;
const TEXTS: Record<number, string> = {
  100: L("첫째"),
  101: L("둘째"),
  200: L("셋째"),
  201: L("넷째"),
  300: L("다섯째"),
  301: L("여섯째"),
  400: L("일곱째"),
  401: L("여덟째"),
};

const isTranslation = (text: string) => typedText(text).trim().startsWith("<meeting_translation>");

/** The FakeRuntime with Haiku; its translation answer from `hook` (else the default script's). */
function runtime(hook: { translate?: (text: string) => FakeStep[] | undefined } = {}, models = MODELS) {
  return new FakeRuntime({
    runTools: true,
    models,
    script: (input, memory) => {
      if (isTranslation(input.text)) {
        const steps = hook.translate?.(input.text);
        if (steps) return steps;
      }
      return defaultScript(input, memory);
    },
  });
}

/** The default script's translation answer, after `before`. */
const answer = (text: string, before: FakeStep[] = []): FakeStep[] => [
  ...before,
  ...defaultScript({ text, model: MEETING_TRANSLATION_MODEL }, []),
];

async function app(
  o: {
    hook?: Parameters<typeof runtime>[0];
    models?: ModelCapability[];
    script?: Script;
    runner?: AudioRunner;
    runtimes?: RuntimeRegistry;
  } = {},
) {
  const rt = runtime(o.hook, o.models);
  const t = await start({
    runtime: rt,
    script: { texts: TEXTS, ...o.script },
    ...(o.runner ? { runner: o.runner } : {}),
    translation: { backoffMs: 0 },
    ...(o.runtimes ? { app: { runtimes: o.runtimes } } : {}),
  });
  return { ...t, rt };
}

async function create(t: App, body: Record<string, unknown> = {}, cookie = t.f.cookies.owner) {
  const r = await t.api(cookie, "POST", "/api/meetings", body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json<CreateMeetingResponse>();
}

/** Pieces uploaded and transcribed in order, then the translation's batches. */
async function feed(t: App, m: CreateMeetingResponse, seqs: number[]) {
  for (const seq of seqs) {
    await t.upload(m, seq, piece(SPEECH(seq * 100)));
    await t.idle();
  }
  await t.app.meetings!.translationIdle();
}

/** `seq.index` → the line's translation, as the page reads it (lines without one left out). */
async function shown(t: App, id: string) {
  const tr = await t.transcript(id);
  return Object.fromEntries(
    meetingLines(tr).flatMap((l) => (l.kind === "speech" && l.translation ? [[l.id, l.translation]] : [])),
  );
}

const translationTurns = (t: { rt: FakeRuntime }) => t.rt.turnLog.filter((x) => isTranslation(x.input));

const rows = (t: App, id: string) =>
  t.db.$client
    .prepare(
      "select seq, line_index, target_lang, status, attempts, text from meeting_translations where meeting_id = ? order by seq, line_index",
    )
    .all(id) as {
    seq: number;
    line_index: number;
    target_lang: string;
    status: string;
    attempts: number;
    text: string | null;
  }[];

function register(value: string) {
  knownSecrets.add(value);
  closers.push(() => knownSecrets.remove(value));
}

describe("off by default, on where it can run (확정 사항 1, T2)", () => {
  it("a meeting is made with Korean and no translation; nothing is sent", async () => {
    const t = await app();
    const st = await (await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json();
    expect(st.translation).toEqual({ available: true, reason: null });
    const m = await create(t);
    expect(m.meeting.translation).toEqual({
      sourceLang: "ko",
      targetLang: null,
      available: true,
      reason: null,
      active: false,
      // RB5: not halted; it could be turned on now.
      halted: null,
    });
    await feed(t, m, [1, 2]);
    expect(await shown(t, m.conversation.id)).toEqual({});
    expect(translationTurns(t)).toEqual([]);
  });

  it("no Haiku 5.5 in the catalogue: not available, a start or a change asking for it is refused", async () => {
    const t = await app({ models: [MODELS[0]!] });
    const st = await (await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json();
    expect(st.translation).toEqual({ available: false, reason: "meeting_translation_model" });
    const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { targetLang: "en" });
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_translation_model"]);
    // Nothing was made.
    expect((await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json().open).toBeNull();
    const m = await create(t);
    expect(m.meeting.translation).toMatchObject({ available: false, reason: "meeting_translation_model" });
    const put = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${m.conversation.id}/translation`, {
      targetLang: "en",
    });
    expect([put.statusCode, put.json().error]).toEqual([409, "meeting_translation_model"]);
    // Off is always allowed (nothing to send).
    const off = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${m.conversation.id}/translation`, {
      targetLang: null,
    });
    expect(off.statusCode).toBe(200);
  });

  it("Haiku not allowed for this user (the admin's policy): not available; a meeting under way sends nothing (RF2: not now)", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const policy = await t.api(
      t.f.cookies.admin,
      "PUT",
      `/api/admin/users/${t.f.users.owner.id}/runtime-policies`,
      {
        items: [
          {
            runtime: "claude-code",
            allowed: true,
            models: ["fake-large"],
            efforts: "all",
            allowPersonal: true,
            allowShared: true,
          },
        ],
      },
    );
    expect(policy.statusCode, policy.body).toBe(200);
    const st = await (await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json();
    expect(st.translation).toEqual({ available: false, reason: "meeting_translation_model" });
    expect((await t.view(m.conversation.id)).translation).toMatchObject({
      available: false,
      reason: "meeting_translation_model",
    });
    await feed(t, m, [1, 2]);
    expect(translationTurns(t)).toEqual([]);
    // RF2 (was: halted for good): not now — never halted; its lines wait (번역 중) until the policy allows Haiku.
    expect(t.app.meetings!.get(m.conversation.id)!.translationHalted).toBeNull();
    expect(await shown(t, m.conversation.id)).toEqual({
      "1.0": { lang: "en", state: "pending" },
      "2.0": { lang: "en", state: "pending" },
      "2.1": { lang: "en", state: "pending" },
    });
  });

  it("a meeting on Codex: not available (no other connection is used), a start asking for it is refused", async () => {
    const runtimes = new RuntimeRegistry();
    const claude = runtime();
    runtimes.register(claude);
    runtimes.register(
      new FakeRuntime({
        id: "codex",
        runTools: true,
        models: [{ id: "fake-codex", label: "C", efforts: [] }],
      }),
    );
    const t = await start({ runtime: claude, script: { texts: TEXTS }, app: { runtimes } });
    const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", {
      settings: { runtime: "codex" },
      targetLang: "en",
    });
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_translation_runtime"]);
    const m = await create(t, { settings: { runtime: "codex" } });
    expect(m.meeting.translation).toMatchObject({ available: false, reason: "meeting_translation_runtime" });
  });
});

describe("confirmed lines only, from the masked transcript (확정 사항 2, T3)", () => {
  it("#300 (B, RQ1): a held line no known value can begin in is sent at its piece's commit — stored at once (a translation like any other); still good once confirmed (never asked again); never in one batch with confirmed lines", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    expect(m.meeting.translation).toMatchObject({ targetLang: "en", available: true, active: true });
    await feed(t, m, [1]);
    const bodies = () =>
      translationTurns(t).map(
        (x) =>
          JSON.parse(x.input.trim().split("\n")[1]!) as {
            context: { id: string; text: string }[];
            lines: { id: string; text: string }[];
          },
      );
    // Its words still held (the last 128 characters), all before the safe end: sent at once — its whole line.
    expect(translationTurns(t)).toHaveLength(1);
    expect(JSON.parse(translationTurns(t)[0]!.input.trim().split("\n")[1]!)).toEqual({
      source: "ko",
      target: "en",
      context: [],
      lines: [{ id: "1.0", text: TEXTS[100] }],
    });
    // Stored at once (the fingerprint of what was sent) and shown.
    expect(await shown(t, id)).toEqual({ "1.0": { lang: "en", text: `[en] ${TEXTS[100]}` } });
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}:${r.attempts}`)).toEqual([
      "1.0:done:1",
    ]);
    await feed(t, m, [2]);
    const s = await shown(t, id);
    expect(s["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
    expect(s["2.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[101]}` });
    expect(s["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    // 1.0's row still good once confirmed (no second call); 2.0 a confirmed batch of its own; 2.1 (held) an early one.
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}:${r.attempts}`)).toEqual([
      "1.0:done:1",
      "2.0:done:1",
      "2.1:done:1",
    ]);
    expect(bodies()).toHaveLength(3);
    const confirmed = bodies().find((b) => b.lines.some((l) => l.id === "2.0"))!;
    expect(confirmed.lines.map((l) => l.id)).toEqual(["2.0"]);
    expect(confirmed.context.map((l) => l.id)).toEqual(["1.0"]);
    const early = bodies().find((b) => b.lines.some((l) => l.id === "2.1"))!;
    expect(early.lines).toEqual([{ id: "2.1", text: TEXTS[200] }]);
    expect(early.context.map((l) => l.id)).toEqual(["1.0", "2.0"]);
    // Haiku on the meeting's connection, an empty history, no tools.
    for (const x of translationTurns(t)) expect(x.model).toBe(MEETING_TRANSLATION_MODEL);
    const ctx = t.rt.contexts.find((c) => c.model === MEETING_TRANSLATION_MODEL)!;
    expect(ctx.history).toEqual([]);
    expect(ctx.tools).toEqual([]);
    expect(ctx.mcp).toBeUndefined();
    // Every session it opened is closed.
    expect(t.rt.closed).toBe(t.rt.opened);
    // The next piece: 2.1 stored from its kept answer; the confirmed batch carries the lines before it as context.
    await feed(t, m, [3]);
    expect(bodies().flatMap((b) => b.lines.map((l) => l.id))).toEqual(
      expect.arrayContaining(["1.0", "2.0", "2.1", "3.0", "3.1"]),
    );
    expect(bodies().flatMap((b) => b.lines.map((l) => l.id))).toHaveLength(5);
    const next = bodies().find((b) => b.lines.some((l) => l.id === "3.0"))!;
    expect(next.context.map((l) => l.id)).toEqual(["1.0", "2.0", "2.1"]);
    expect(next.lines.map((l) => l.id)).toEqual(["3.0"]);
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}`)).toEqual(["1.0", "2.0", "2.1", "3.0", "3.1"]);
  });

  it("the tool, the turn's note and the minutes read the original only", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect(JSON.stringify(await t.transcript(id))).toContain("[en] ");
    const reader = { userId: t.f.users.owner.id, conversationId: id };
    const tool = t.app.meetings!.readTool(reader, {});
    expect(tool.ok).toBe(true);
    expect(JSON.stringify(tool)).not.toContain("[en]");
    expect(JSON.stringify(tool)).toContain("첫째");
    expect(t.app.meetings!.turnNote(reader)).not.toContain("[en]");
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { original: true }))).not.toContain("[en]");
  });

  it("the same language as the source is never sent", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "ko" });
    await feed(t, m, [1, 2, 3]);
    expect(translationTurns(t)).toEqual([]);
    expect(await shown(t, m.conversation.id)).toEqual({});
  });
});

describe("languages (확정 사항 3, T6)", () => {
  it("the source language is Whisper's for the words (piece and flush) only; the speakers' calls are unchanged", async () => {
    const s = scripted({ texts: TEXTS });
    const langs: (string | null)[] = [];
    const runner: AudioRunner = {
      ...s.runner,
      transcribe: (job, signal) => {
        langs.push(job.language);
        return s.runner.transcribe(job, signal);
      },
    };
    const t = await app({ runner });
    const m = await create(t, { sourceLang: "en" });
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.idle();
    // Two pieces and the last one's tail.
    expect(langs).toEqual(["en", "en", "en"]);
    expect(t.app.meetings!.get(m.conversation.id)).toMatchObject({ sourceLang: "en", targetLang: null });
  });

  it("자동 감지: Whisper detects (no language given); each unit's language is kept; a line in the target is skipped", async () => {
    const s = scripted({ texts: TEXTS });
    const asked: (string | null)[] = [];
    let n = 0;
    const runner: AudioRunner = {
      ...s.runner,
      transcribe: async (job, signal) => {
        asked.push(job.language);
        const r = await s.runner.transcribe(job, signal);
        // The first unit English, the next ones Korean.
        return r.ok ? { ...r, language: n++ === 0 ? "en" : "ko" } : r;
      },
    };
    const t = await app({ runner });
    const m = await create(t, { sourceLang: "auto", targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    expect(asked).toEqual([null, null, null]);
    const segs = t.app.meetings!.pieces(id).flatMap((p) => (p.segments ?? []).map((x) => x.lang));
    expect(segs.slice(0, 3)).toEqual(["en", "ko", "ko"]);
    const sh = await shown(t, id);
    // 1.0 was English: not translated into English.
    expect(sh["1.0"]).toBeUndefined();
    expect(sh["2.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[101]}` });
    const sent = translationTurns(t).map((x) => JSON.parse(x.input.trim().split("\n")[1]!));
    expect(sent[0].source).toBe("auto");
    expect(sent.flatMap((b: { lines: { id: string }[] }) => b.lines.map((l) => l.id))).not.toContain("1.0");
  });

  it("Whisper's reported language as a short code (an additive field of the report)", () => {
    expect(whisperLanguage("ko")).toBe("ko");
    expect(whisperLanguage("English")).toBe("en");
    expect(whisperLanguage(null)).toBeUndefined();
    expect(whisperLanguage("<script>")).toBeUndefined();
  });

  it("the target changes from the next line on (the server's boundary); off revokes every approval (RD1)", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const put = (targetLang: string | null) =>
      t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
    const r = await put("ja");
    expect(r.statusCode).toBe(200);
    expect(r.json<MeetingView>().translation).toMatchObject({ targetLang: "ja" });
    // The same again: nothing changes.
    expect((await put("ja")).statusCode).toBe(200);
    await feed(t, m, [3]);
    let sh = await shown(t, id);
    // 2.1 existed (held) when it changed: English; piece 3's lines are new: Japanese.
    expect(sh["2.1"]).toMatchObject({ lang: "en" });
    expect(sh["3.0"]).toEqual({ lang: "ja", text: `[ja] ${TEXTS[201]}` });
    expect((await put(null)).statusCode).toBe(200);
    await feed(t, m, [4]);
    sh = await shown(t, id);
    // RD1: off revokes every approval — what was translated stays shown (3.1's early batch, stored at once — RQ1), the
    // rest 번역 실패.
    expect(sh["3.0"]).toEqual({ lang: "ja", text: `[ja] ${TEXTS[201]}` });
    expect(sh["3.1"]).toEqual({ lang: "ja", text: `[ja] ${TEXTS[300]}` });
    expect(sh["4.0"]).toBeUndefined();
    expect(sh["4.1"]).toBeUndefined();
    expect(
      t.db.$client
        .prepare(
          "select from_seq, from_index, target_lang from meeting_translation_targets where meeting_id = ? order by from_seq, from_index",
        )
        .all(id),
    ).toEqual([
      { from_seq: 0, from_index: 0, target_lang: "en" },
      { from_seq: 2, from_index: 2, target_lang: "ja" },
      { from_seq: 3, from_index: 2, target_lang: null },
    ]);
    // Every stored row keeps the target its line was given.
    expect(rows(t, id).map((x) => `${x.seq}.${x.line_index}:${x.target_lang}`)).toEqual([
      "1.0:en",
      "2.0:en",
      "2.1:en",
      "3.0:ja",
      "3.1:ja",
    ]);
  });

  it("the change route: the owner only, recording or finishing only, a known target only", async () => {
    const t = await app();
    const m = await create(t);
    const id = m.conversation.id;
    const bad = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: "fr",
    });
    expect(bad.statusCode).toBe(400);
    const other = await t.api(t.f.cookies.shared, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: "en",
    });
    expect(other.statusCode).toBeGreaterThanOrEqual(403);
    expect(t.app.meetings!.get(id)!.targetLang).toBeNull();
    // No Origin / CSRF header: refused before anything (the write rules of every route).
    const plain = await t.app.inject({
      method: "PUT",
      url: `/api/meetings/${id}/translation`,
      headers: { host: "localhost:3000", cookie: t.f.cookies.owner, "content-type": "application/json" },
      payload: { targetLang: "en" },
    });
    expect(plain.statusCode).toBe(403);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    const late = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: "en",
    });
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_not_recording"]);
  });
});

describe("the end contract (T4)", () => {
  it("the end never waits: done while a batch is held; then the last lines are translated and the stream may end", async () => {
    const hold = { on: false };
    const t = await app({
      hook: { translate: (text) => (hold.on ? answer(text, [{ gate: "tr-end" }]) : undefined) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    hold.on = true;
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    const end = await t.settle(id);
    // The minutes are done although the last lines' batch is still held.
    expect(end?.status).toBe("done");
    expect(t.app.meetings!.view(id)!.translation).toMatchObject({ active: true });
    const before = await shown(t, id);
    // #300 (B): 2.1 was translated while held — stored from its kept answer once the end confirmed it.
    expect(before["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    expect(before["2.2"]).toEqual({ lang: "en", state: "pending" });
    hold.on = false;
    releaseGate("tr-end");
    await t.app.meetings!.translationIdle();
    const after = await shown(t, id);
    expect(after["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    expect(after["2.2"]).toEqual({ lang: "en", text: `[en] ${TEXTS[201]}` });
    // Nothing left: no longer translated here (the live stream may end now).
    expect(t.app.meetings!.view(id)!.translation).toMatchObject({ active: false });
    // Reopened later: read with its translations.
    expect((await t.transcript(id)).pieces.length).toBe(2);
    expect(JSON.stringify(await t.transcript(id))).toContain(`[en] ${TEXTS[201]}`);
  });

  for (const how of ["stop", "delete", "switch", "close"] as const)
    it(`a batch under way when the meeting is ${how === "switch" ? "switched off" : how === "close" ? "closed with the server" : how === "stop" ? "stopped" : "deleted"}: stopped, its answer never stored`, async () => {
      const t = await app({ hook: { translate: (text) => answer(text, [{ gate: `tr-${how}` }]) } });
      const m = await create(t, { targetLang: "en" });
      const id = m.conversation.id;
      for (const seq of [1, 2]) {
        await t.upload(m, seq, piece(SPEECH(seq * 100)));
        await t.idle();
      }
      // #300: 1.0's early batch (sent while held) and 2.0's confirmed one, both under way.
      await vi.waitFor(() => expect(translationTurns(t)).toHaveLength(2));
      if (how === "stop")
        await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
      else if (how === "delete") await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
      else if (how === "switch") t.app.meetings!.setEnabled(false);
      else await t.app.meetings!.close();
      releaseGate(`tr-${how}`);
      await t.app.meetings!.translationIdle();
      await new Promise((r) => setTimeout(r, 50));
      expect(rows(t, id)).toEqual([]);
      // Never sent again.
      expect(translationTurns(t)).toHaveLength(2);
      expect(t.rt.closed).toBe(t.rt.opened);
      if (how === "stop") {
        // RB1: halted for good and no longer recording — its lines left untranslated say 번역 실패.
        const sh = await shown(t, id);
        expect(Object.values(sh).every((x) => "state" in x && x.state === "failed")).toBe(true);
        expect(t.app.meetings!.view(id)!.translation).toMatchObject({ active: false });
      }
    });

  it("the conversation moved to Codex while a batch is under way: it is stored — the pinned connection goes on (RF1)", async () => {
    let gated = true;
    const t = await app({
      hook: { translate: (text) => (gated ? answer(text, [{ gate: "tr-access" }]) : undefined) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    // #300: 1.0's early batch and 2.0's confirmed one.
    await vi.waitFor(() => expect(translationTurns(t)).toHaveLength(2));
    // The conversation moves to a runtime without translation (as the chip would): its minutes would go there, the
    // translation stays on the Claude connection pinned when it was turned on.
    t.db.$client
      .prepare("update conversations set runtime = 'codex', model = 'fake-codex' where id = ?")
      .run(id);
    t.app.meetings!.wake();
    gated = false;
    releaseGate("tr-access");
    await t.app.meetings!.translationIdle();
    expect(rows(t, id).map((r) => r.status)).toEqual(["done", "done", "done"]);
    // RF1 (was: halted — connection): never halted by where the minutes go.
    expect(t.app.meetings!.view(id)!.translation).toMatchObject({ available: true, halted: null });
  });
});

describe("a value registered later (T3)", () => {
  it("a batch under way is dropped and made again from the masked words; the stored ones never hold the value", async () => {
    const value = "zzSYNTHtr287valueAlpha";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    let held = true;
    const t = await app({
      script: { texts },
      hook: { translate: (text) => (held ? answer(text, [{ gate: "tr-reg" }]) : undefined) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    for (const seq of [1, 2]) {
      await t.upload(m, seq, piece(SPEECH(seq * 100)));
      await t.idle();
    }
    // #300: 1.0's early batch and 2.0's confirmed one (1.0 its context).
    await vi.waitFor(() => expect(translationTurns(t)).toHaveLength(2));
    // What went before the registration cannot be called back (the page says so).
    for (const x of translationTurns(t)) expect(x.input).toContain(value);
    register(value);
    held = false;
    releaseGate("tr-reg");
    await t.app.meetings!.translationIdle();
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    // Made again from the masked words; nothing stored or shown holds the value.
    expect(translationTurns(t).length).toBeGreaterThanOrEqual(3);
    for (const x of translationTurns(t).slice(2)) expect(x.input).not.toContain(value);
    expect(
      translationTurns(t)
        .slice(2)
        .some((x) => x.input.includes("[숨김]")),
    ).toBe(true);
    const sh = await shown(t, id);
    expect(sh["1.0"]).toMatchObject({ lang: "en", text: expect.stringContaining("[숨김]") });
    expect(JSON.stringify(rows(t, id))).not.toContain(value);
    expect(JSON.stringify(sh)).not.toContain(value);
  });

  it("a stored translation whose source reads differently now is hidden at once and made again (its later batch too)", async () => {
    const value = "zzSYNTHtr287valueBeta";
    const texts = { ...TEXTS, 101: `${value} ${"가".repeat(140)}` };
    const t = await app({ script: { texts } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    const before = await shown(t, id);
    expect(before["2.0"]).toMatchObject({ text: expect.stringContaining(value) });
    // 2.1 and 3.0 were a later batch with 2.0 as context.
    const sentBefore = translationTurns(t).length;
    // Registered: at the very next read, nothing shows the value (its line and the batch that read it as context).
    knownSecrets.add(value);
    closers.push(() => knownSecrets.remove(value));
    const now = await shown(t, id);
    expect(JSON.stringify(now)).not.toContain(value);
    expect(now["2.0"]).toEqual({ lang: "en", state: "pending" });
    expect(now["2.1"]).toEqual({ lang: "en", state: "pending" });
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    const after = await shown(t, id);
    expect(after["2.0"]).toMatchObject({ text: expect.stringContaining("[숨김]") });
    expect(after["2.1"]).toMatchObject({ text: `[en] ${TEXTS[200]}` });
    expect(translationTurns(t).length).toBeGreaterThan(sentBefore);
    for (const x of translationTurns(t).slice(sentBefore)) expect(x.input).not.toContain(value);
    expect(JSON.stringify(rows(t, id))).not.toContain(value);
  });

  it("a translation that writes the value itself is stored and shown masked (across two lines too)", async () => {
    const value = "zzSYNTHtr287valueGamma";
    register(value);
    const t = await app({
      hook: {
        translate: (text) => {
          const body = JSON.parse(typedText(text).trim().split("\n")[1]!) as { lines: { id: string }[] };
          // The model "leaks" the value, split over the batch's two lines.
          const half = value.length / 2;
          const translations = body.lines.map((l, i) => ({
            id: l.id,
            text: i === 0 ? `앞 ${value.slice(0, half)}` : `${value.slice(half)} 뒤`,
          }));
          return [{ text: JSON.stringify({ translations }) }];
        },
      },
    });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const stored = JSON.stringify(rows(t, m.conversation.id));
    expect(stored).not.toContain(value);
    expect(stored).not.toContain(value.slice(0, 11));
    expect(stored).toContain("[숨김]");
    expect(JSON.stringify(await shown(t, m.conversation.id))).not.toContain(value.slice(0, 11));
  });
});

describe("retries, failure and usage (T1, T7)", () => {
  it("a failed batch is tried again a few times, then the lines say 번역 실패; the end is not held", async () => {
    let fails = 0;
    const t = await app({
      hook: {
        translate: () => {
          fails++;
          return [{ fail: "boom" }];
        },
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // #300: three tries of the confirmed batch, and one early try each for 1.0 and 2.1 (held) — never counted.
    expect(fails).toBe(5);
    expect(await shown(t, id)).toMatchObject({
      "1.0": { lang: "en", state: "failed" },
      "2.0": { lang: "en", state: "failed" },
      "2.1": { lang: "en", state: "pending" },
    });
    expect(rows(t, id).map((r) => [r.status, r.attempts])).toEqual([
      ["failed", 3],
      ["failed", 3],
    ]);
    expect(t.rt.closed).toBe(t.rt.opened);
  });

  it("an answer that is not the JSON asked for counts as a failed try; the next one stores it", async () => {
    let n = 0;
    const t = await app({
      hook: {
        // The confirmed batch of 2.0 (1.0 and 2.1 went early, while held, and were stored at once).
        translate: (text) =>
          text.includes('"id":"2.0"') && !text.includes('"lines":[{"id":"2.1"') && n++ === 0
            ? [{ text: "죄송해요, 번역할 수 없어요." }]
            : answer(text),
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect(rows(t, id).map((r) => [r.status, r.attempts])).toEqual([
      ["done", 1],
      ["done", 2],
      ["done", 1],
    ]);
    expect((await shown(t, id))["2.0"]).toMatchObject({ text: `[en] ${TEXTS[101]}` });
  });

  it("every batch is its own usage row: purpose meeting_translation, Haiku, the meeting's conversation", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2, 3]);
    const usage = t.db.$client
      .prepare(
        "select run_id, attempt, purpose, model, runtime, conversation_id, user_id, input_tokens from usage_records where purpose = 'meeting_translation'",
      )
      .all() as {
      run_id: string;
      attempt: number;
      purpose: string;
      model: string;
      conversation_id: string;
    }[];
    expect(usage).toHaveLength(translationTurns(t).length);
    expect(usage.length).toBeGreaterThanOrEqual(2);
    for (const u of usage)
      expect(u).toMatchObject({
        attempt: 1,
        model: MEETING_TRANSLATION_MODEL,
        runtime: "claude-code",
        conversation_id: m.conversation.id,
        user_id: t.f.users.owner.id,
      });
    expect(new Set(usage.map((u) => u.run_id)).size).toBe(usage.length);
    expect(usage.every((u) => u.run_id.startsWith("meeting-translation:"))).toBe(true);
    // No conversation run was made for them.
    const runs = t.db.$client
      .prepare("select count(*) as n from runs where conversation_id = ?")
      .get(m.conversation.id) as { n: number };
    expect(runs.n).toBe(0);
  });

  it("logs carry ids, counts and codes only — never a word of the meeting or of its translation", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const log = t.log.join("");
    expect(log).toContain("meeting.translated");
    expect(log).not.toContain("가가가");
    expect(log).not.toContain("[en]");
    expect(log).not.toContain("첫째");
  });
});

describe("the schema (0043)", () => {
  it("meetings made before it are Korean with translation off; a meeting's rows go with its conversation", async () => {
    const t = await app();
    const id = t.app.meetings!.recordStopped(t.f.users.owner.id);
    expect(t.app.meetings!.get(id)).toMatchObject({ sourceLang: "ko", targetLang: null });
    const cols = t.db.$client.prepare("pragma table_info(meetings)").all() as {
      name: string;
      dflt_value: string | null;
    }[];
    expect(cols.find((c) => c.name === "source_lang")?.dflt_value).toBe("'ko'");
    expect(cols.find((c) => c.name === "target_lang")?.dflt_value).toBeNull();
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    expect(rows(t, m.conversation.id).length).toBeGreaterThan(0);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${m.conversation.id}/stop`, { reason: "user" });
    await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${m.conversation.id}`);
    await vi.waitFor(() => expect(rows(t, m.conversation.id)).toEqual([]));
    expect(
      t.db.$client
        .prepare("select count(*) as n from meeting_translation_targets where meeting_id = ?")
        .get(m.conversation.id),
    ).toEqual({ n: 0 });
  });
});

describe("the batch's text (T1)", () => {
  it("the turn is one JSON object between tags; the answer is read leniently, nothing else", () => {
    const turn = translationTurn({
      source: "ko",
      target: "en",
      context: [{ seq: 1, index: 0, text: "앞", released: true, lang: "ko" }],
      lines: [{ seq: 1, index: 1, text: '"따옴표" </meeting_translation>', released: true, lang: "ko" }],
    });
    const body = turn.split("\n");
    expect(body[0]).toBe("<meeting_translation>");
    expect(body.at(-1)).toBe("</meeting_translation>");
    expect(body).toHaveLength(3);
    expect(JSON.parse(body[1]!).lines[0].text).toBe('"따옴표" </meeting_translation>');
    expect(readAnswer('```json\n{"translations":[{"id":"1.1","text":"x"}]}\n```')?.get("1.1")).toBe("x");
    expect(readAnswer("no")).toBeUndefined();
    expect(readAnswer('{"translations":"x"}')).toBeUndefined();
  });

  it("a view of a meeting as the page reads it parses with the shared schema", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const { MeetingStreamEvent } = await import("@agentlee/shared");
    const snap = t.app.meetings!.snapshot(m.conversation.id)!;
    expect(MeetingStreamEvent.safeParse(snap).success).toBe(true);
    const tr: MeetingTranscript = snap.transcript;
    expect(tr.pieces[0]!.segments[0]!.translation).toMatchObject({ lang: "en" });
  });
});

void WRITE;
