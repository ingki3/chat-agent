import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL, type MeetingTranscript } from "@agentlee/shared";
import { releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { closers, piece, SPEECH, start } from "./helpers/meeting-app.js";
import {
  answer,
  answerWith,
  app,
  body,
  connect,
  create,
  feed,
  joinedDisplay,
  register,
  rows,
  runtime,
  shown,
  TEXTS,
  turns,
  upload,
  type App,
} from "./helpers/translation-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 7, RE1–RE3: a translated meeting's `?since=` is the whole
 * transcript, every send and save on a judgment of the epoch now (a missed judgment halts — connection), notices only
 * after a commit, the start's judgment for an earlier start's meetings only, a late limit never over a newer one, and an
 * invalid batch's lines trying afresh. FakeRuntime and synthetic values only — never a real model.
 */

const halted = (t: App, id: string) => t.app.meetings!.get(id)!.translationHalted;
const settings = (t: App, id: string, useShared: boolean) =>
  t.api(t.f.cookies.owner, "PUT", `/api/conversations/${id}/settings`, { useShared });
/** A full read with an incremental read applied (its pieces replace those of the same `seq`, new ones added). */
const applied = (full: MeetingTranscript, since: MeetingTranscript): MeetingTranscript => ({
  ...since,
  pieces: [
    ...full.pieces.map((p) => since.pieces.find((q) => q.seq === p.seq) ?? p),
    ...since.pieces.filter((q) => !full.pieces.some((p) => p.seq === q.seq)),
  ],
});
/** The database's reads whose SQL matches `re` fail while `on()` says so (an injected failure). */
function failReads(t: App, re: RegExp, on: () => boolean) {
  const client = t.db.$client;
  const prepare = client.prepare.bind(client);
  const hits = { n: 0 };
  client.prepare = ((source: string) => {
    if (on() && re.test(source)) {
      hits.n++;
      throw new Error("injected read failure");
    }
    return prepare(source);
  }) as typeof client.prepare;
  closers.push(async () => {
    client.prepare = prepare;
  });
  return hits;
}

describe("P1-1, P1-2 (RE1): a translated meeting's `?since=` is the whole transcript", () => {
  it("a translation arriving: the read before with `?since=` applied is the full read (a value across pieces masked)", async () => {
    const value = "zzSYNTHr7acrossPieces";
    const head = value.slice(0, 10);
    const rest = value.slice(10);
    register(value);
    // 1.0's translation ends with the value's head; 2.0's own words begin with the rest.
    const texts = { ...TEXTS, 101: `${rest} ${"가".repeat(140)}` };
    const t = await app({
      texts,
      limits: { lines: 1, context: 0 },
      hook: {
        translate: (x) =>
          body(x).lines[0]!.id === "1.0"
            ? [{ gate: "r7-arrive" }, ...answerWith(x, { "1.0": `앞 ${head}` })]
            : answer(x),
      },
    });
    closers.push(async () => releaseGate("r7-arrive"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(turns(t).length).toBeGreaterThan(0));
    const f0 = await t.transcript(id);
    releaseGate("r7-arrive");
    await t.app.meetings!.translationIdle();
    const f1 = await t.transcript(id);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.any(String) });
    const since = await t.transcript(id, f0.version);
    // Every piece, whatever the version asked.
    expect(since.pieces.map((p) => p.seq)).toEqual(f1.pieces.map((p) => p.seq));
    expect(joinedDisplay(applied(f0, since))).toBe(joinedDisplay(f1));
    expect(joinedDisplay(f1)).not.toContain(value);
    // `?since=` the version now too: still whole.
    expect((await t.transcript(id, f1.version)).pieces.length).toBe(f1.pieces.length);
  });

  it("a registration whose list of translated meetings could not be read: `?since=` still reads as a full read", async () => {
    const value = "zzSYNTHr7listFails";
    const head = value.slice(0, 9);
    const rest = value.slice(9);
    const texts = { ...TEXTS, 101: `${"가".repeat(140)} ${head}` };
    const t = await app({
      texts,
      limits: { lines: 1, context: 0 },
      hook: { translate: (x) => answerWith(x, { "2.0": `${rest} 뒤` }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    const f0 = await t.transcript(id);
    let failing = true;
    const hits = failReads(t, /select distinct meeting_id/i, () => failing);
    register(value);
    failing = false;
    expect(hits.n).toBeGreaterThan(0);
    await t.app.storedRescrub!.idle();
    const f1 = await t.transcript(id);
    expect(joinedDisplay(f1)).not.toContain(value);
    expect(joinedDisplay(applied(f0, await t.transcript(id, f0.version)))).toBe(joinedDisplay(f1));
  });

  it("a meeting never translated keeps its incremental `?since=` (RB4)", async () => {
    const t = await app();
    const m = await create(t);
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    const f0 = await t.transcript(id);
    await upload(t, m, [3]);
    const since = await t.transcript(id, f0.version);
    expect(since.pieces.length).toBeLessThan((await t.transcript(id)).pieces.length);
    expect(since.pieces.map((p) => p.seq)).not.toContain(1);
  });
});

describe("P1-3 (RE2): a judgment at an approvals change that failed", () => {
  it("A→B with the meetings' list unreadable: the conversation's own meeting judged by its id — halted at once", async () => {
    const t = await app({ needsConnection: true });
    connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    let failing = true;
    const hits = failReads(t, /translation_pinned = 1 and translation_halted is null/i, () => failing);
    expect((await settings(t, id, true)).statusCode).toBe(200);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect(hits.n).toBeGreaterThan(0);
    expect((await settings(t, id, false)).statusCode).toBe(200);
    failing = false;
    await feed(t, m, [3]);
    expect(turns(t)).toHaveLength(before);
    expect(halted(t, id)).toBe("meeting_translation_connection");
  });

  it("a change whose list could not be read (not the meeting's own): its next judgment halts it — nothing more goes", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    let failing = true;
    const hits = failReads(t, /translation_pinned = 1 and translation_halted is null/i, () => failing);
    // A connection write (no conversation): who to judge cannot be read.
    t.app.connections!.store.setTestResult(c.shared, "passed", "ok", 1);
    failing = false;
    expect(hits.n).toBeGreaterThan(0);
    expect(halted(t, id)).toBeNull();
    await feed(t, m, [3]);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect(turns(t)).toHaveLength(before);
  });
});

describe("P2-1 (RE3): a notice only after its transaction committed", () => {
  it("a conversation's settings written in a transaction that rolled back: no approvals change; committed: one", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    const store = t.app.conversations!;
    const epoch = () => t.app.meetings!.translationEpoch();
    const s = { runtime: "claude-code" as const, model: "fake-large", effort: null, useShared: true };
    const e0 = epoch();
    expect(() =>
      t.db.$client.transaction(() => {
        store.setSettings(id, s);
        throw new Error("rolled back");
      })(),
    ).toThrow("rolled back");
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
    expect(epoch()).toBe(e0);
    expect(store.get(id)!.useShared).toBe(false);
    t.db.$client.transaction(() => store.setSettings(id, s))();
    await new Promise((r) => setImmediate(r));
    expect(epoch()).toBeGreaterThan(e0);
  });
});

describe("P2-2 (RE3): the start's judgment is for an earlier start's meetings only", () => {
  it("its list unreadable while a new meeting is made and translated: that meeting is never halted by it", async () => {
    const t = await app();
    await t.app.close();
    closers.pop();
    let failing = true;
    const hits = failReads(t, /"boot" <> \?/i, () => failing);
    const rt = runtime({});
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: rt,
      script: { texts: TEXTS },
      translation: { backoffMs: 0 },
    });
    const r = await later.api(later.f.cookies.owner, "POST", "/api/meetings", { targetLang: "en" });
    expect(r.statusCode, r.body).toBe(201);
    const m = r.json();
    const id = m.conversation.id as string;
    for (const seq of [1, 2]) {
      await later.upload(m, seq, piece(SPEECH(seq * 100)));
      await later.idle();
    }
    await later.app.meetings!.translationIdle();
    expect(hits.n).toBeGreaterThan(0);
    failing = false;
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    expect(later.app.meetings!.get(id)!.translationHalted).toBeNull();
    expect(rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL).length).toBeGreaterThan(0);
  });
});

describe("P2-3 (RE3): a limit written late never replaces a newer one", () => {
  it("a 1-hour limit recorded, then an older 12-second one written: the store keeps the hour", async () => {
    {
      const t = await app({ needsConnection: true });
      const c = connect(t);
      const store = t.app.connections!.store;
      const scope = `model:${MEETING_TRANSLATION_MODEL}`;
      const now = Date.now();
      store.recordLimit(c.personal, scope, now + 3_600_000, now);
      store.recordLimit(c.personal, scope, now + 12_000, now - 1000);
      expect(store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).toBe(now + 3_600_000);
      // A newer one still replaces it.
      store.recordLimit(c.personal, scope, now + 60_000, now + 1);
      expect(store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).toBe(now + 60_000);
    }
  });
});

describe("P2-4 (RE3): an invalid batch's lines try afresh", () => {
  it("1.0 and 2.0 failed together three times; 2.0's value registered: both translated again", async () => {
    const value = "zzSYNTHr7batchValue";
    const texts = { ...TEXTS, 101: `${value} ${"가".repeat(140)}` };
    let fail = true;
    const t = await app({
      texts,
      hook: { translate: (x): FakeStep[] => (fail ? [{ text: "not json" }] : answer(x)) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    for (let i = 0; i < 6; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    const sh0 = await shown(t, id);
    expect(sh0["1.0"]).toEqual({ lang: "en", state: "failed" });
    expect(sh0["2.0"]).toEqual({ lang: "en", state: "failed" });
    fail = false;
    register(value);
    await t.app.storedRescrub!.idle();
    for (let i = 0; i < 4; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    const done = rows(t, id)
      .filter((r) => r.status === "done")
      .map((r) => `${r.seq}.${r.line_index}`);
    expect(done).toContain("1.0");
    expect(done).toContain("2.0");
  });
});
