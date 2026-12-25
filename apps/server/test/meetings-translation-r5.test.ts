import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import { releaseGate } from "../src/runtime/fake.js";
import { closers, start } from "./helpers/meeting-app.js";
import {
  answer,
  answerWith,
  app,
  connect,
  create,
  feed,
  inFlight,
  joinedDisplay,
  L,
  register,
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
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 5, RC1–RC4: a halt is for good in its meeting (no re-approval —
 * PUT only while active), what a read returns masked in the order it is shown (each line's words, then its translation),
 * a restart that cut a translation halts it, the end's pieces in `?since=`, approvals changed only by writes, a usage
 * limit the store decides once recorded, and no wait on a limit with nothing to send. FakeRuntime and synthetic values
 * only — never a real model.
 */

const put = (t: App, id: string, targetLang: string | null) =>
  t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
const halted = (t: App, id: string) => t.app.meetings!.get(id)!.translationHalted;
/** Every line id a translation turn sent (its lines and its context). */
const sentIds = (t: { rt: Parameters<typeof turns>[0]["rt"] }) =>
  turns(t).flatMap((x) => {
    const b = JSON.parse(x.input.trim().split("\n")[1]!) as {
      lines: { id: string }[];
      context: { id: string }[];
    };
    return [...b.lines, ...b.context].map((l) => l.id);
  });
/** Passes run until the meeting is over (its minutes done or failed). */
async function ended(t: App, id: string) {
  await vi.waitFor(async () => {
    t.app.meetings!.wake();
    await t.app.meetings!.idle();
    expect(["done", "failed"]).toContain(t.app.meetings!.get(id)!.status);
  });
}
const boundaries = (t: App, id: string) =>
  t.db.$client
    .prepare(
      "select from_seq, from_index, target_lang, revoked from meeting_translation_targets where meeting_id = ? order by from_seq, from_index",
    )
    .all(id) as {
    from_seq: number;
    from_index: number;
    target_lang: string | null;
    revoked: string | null;
  }[];

describe("P1-1 (RC2): masked in the order shown — a line's words, then its translation", () => {
  it("a known value split between a line's end and its translation's start is never returned whole", async () => {
    const value = "zzSYNTHr5splitValue";
    const head = value.slice(0, 10);
    const rest = value.slice(10);
    // 2.0's own words end with the value's first part; its translation begins with the rest.
    const texts = { ...TEXTS, 101: `${"가".repeat(140)} ${head}` };
    const t = await app({
      texts,
      limits: { lines: 1, context: 0 },
      hook: { translate: (x) => answerWith(x, { "2.0": `${rest} 뒤` }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    register(value);
    await feed(t, m, [1, 2, 3]);
    const full = await t.transcript(id);
    expect(joinedDisplay(full)).not.toContain(value);
    expect(joinedDisplay(full)).toContain("[숨김]");
    // The same for `?since=` (what it returns, shown in order) — the SSE sends what a full read returns.
    const since = await t.transcript(id, 0);
    expect(joinedDisplay(since)).not.toContain(value);
  });
});

describe("P1-2 (RC1, RF2): halted is for good — the pinned key replaced", () => {
  it("its key replaced: halted(connection), every approval revoked; turning it on again 409, nothing sent", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    expect(before).toBeGreaterThan(0);
    t.app.connections!.store.update(c.personal, { secret: `sk-ant-TRANSLATER5KEY${"k".repeat(24)}` });
    await feed(t, m, [3]);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect(boundaries(t, id).every((b) => b.revoked !== null)).toBe(true);
    const r = await put(t, id, "en");
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_translation_unavailable"]);
    expect((await put(t, id, null)).statusCode).toBe(409);
    t.app.connections!.store.setTestResult(c.personal, "passed", "ok", 2);
    await feed(t, m, [4]);
    expect(turns(t)).toHaveLength(before);
  });
});

describe("P1-4 (RC1): a decided halt, not written yet, is never lifted by a PUT", () => {
  it("the halt's write fails (the pinned connection removed), the database healthy again: PUT 409 before the retry", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r5_fail_halt BEFORE UPDATE OF translation_halted ON meetings BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r5_fail_halt"));
    t.app.connections!.store.disconnect(c.personal);
    await feed(t, m, [3]);
    expect(halted(t, id)).toBeNull();
    t.db.$client.exec("DROP TRIGGER r5_fail_halt");
    // No pass between: the decided halt (memory) refuses it.
    const r = await put(t, id, "en");
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_translation_unavailable"]);
    await feed(t, m, [4]);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect(turns(t)).toHaveLength(before);
    expect(sentIds(t)).not.toContain("3.0");
    expect(boundaries(t, id).every((b) => b.revoked === "meeting_translation_connection")).toBe(true);
  });
});
describe("P1-5 (RC3): a restart that cut a translation halts it, whatever the minutes' state", () => {
  it("the minutes done, its last batch under way at the restart: halted(meeting_interrupted); a later registration sends nothing", async () => {
    const value = "zzSYNTHr5bootValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    let gated = false;
    let gateOn = false;
    const t = await app({
      texts,
      hook: {
        translate: (x) => {
          // Lines up to 2.0 translated; the batch with 2.1 waits until the restart.
          if (gateOn && x.includes('"id":"2.1"')) {
            gated = true;
            return answer(x, [{ gate: "r5-boot" }]);
          }
          return answer(x);
        },
      },
      limits: { lines: 1 },
    });
    closers.push(async () => releaseGate("r5-boot"));
    // Another meeting that finished translating before the restart stays as it is.
    const done = await create(t, { targetLang: "en" });
    await feed(t, done, [1, 2]);
    expect((await t.finish(done, 2)).statusCode).toBe(200);
    await ended(t, done.conversation.id);
    await t.app.meetings!.translationIdle();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    gateOn = true;
    await upload(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await vi.waitFor(() => {
      // The next batch goes on the next pass: driven here, no timer does (#382).
      t.app.meetings!.wake();
      expect(gated).toBe(true);
    });
    await ended(t, id);
    expect(t.app.meetings!.get(id)!.status).toBe("done");
    expect(halted(t, id)).toBeNull();
    await t.app.close();
    closers.pop();
    releaseGate("r5-boot");
    const rt2 = runtime({});
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: rt2,
      script: { texts },
      translation: { backoffMs: 0, lines: 1, early: false },
    });
    await later.idle();
    expect(later.app.meetings!.get(id)!.translationHalted).toBe("meeting_interrupted");
    expect(later.app.meetings!.get(done.conversation.id)!.translationHalted).toBeNull();
    const sh = await shown({ ...later, rt: rt2 } as never, id);
    // What was translated stays shown (not a connection halt); the cut lines 번역 실패.
    expect(sh["1.0"]).toMatchObject({ text: expect.any(String) });
    expect(sh["2.1"]).toEqual({ lang: "en", state: "failed" });
    register(value);
    await later.app.storedRescrub!.idle();
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    // Nothing of either earlier-start meeting is sent again (#297, the approved restart rule): not the halted one, and
    // not the one translated before the restart — its stale translation is only removed.
    const sessions = rt2.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL);
    expect(sessions.filter((x) => x.conversationId === id)).toEqual([]);
    expect(sessions.filter((x) => x.conversationId === done.conversation.id)).toEqual([]);
    expect((await shown({ ...later, rt: rt2 } as never, id))["2.1"]).toEqual({ lang: "en", state: "failed" });
  });
});

describe("P2-1 (RC4): the end's newly failed lines come with `?since=`", () => {
  it("halted (its key replaced) and ended: every piece whose lines changed is in `?since=` the version before the end", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    // RF2 (was: halted by policy — now only "not now"): the pinned key replaced halts it.
    t.app.connections!.store.update(c.personal, { secret: `sk-ant-TRANSLATER5END${"e".repeat(24)}` });
    await upload(t, m, [2, 3, 4]);
    const f0 = await t.transcript(id);
    expect((await t.finish(m, 4)).statusCode).toBe(200);
    await t.settle(id);
    const f1 = await t.transcript(id);
    const since = await t.transcript(id, f0.version);
    const diff = f1.pieces.filter(
      (p) => JSON.stringify(p) !== JSON.stringify(f0.pieces.find((q) => q.seq === p.seq)),
    );
    expect(diff.length).toBeGreaterThan(0);
    for (const p of diff) expect(since.pieces.map((q) => q.seq)).toContain(p.seq);
    // Every untranslated line 번역 실패 at the end.
    const sh = await shown(t, id);
    for (const l of ["2.0", "3.0", "4.0", "4.1"]) expect(sh[l]).toEqual({ lang: "en", state: "failed" });
  });
});

describe("P2-2 (RC4, RF3): a settings preview stops nothing", () => {
  it("another user's settings preview while a batch is awaited: nothing stopped, each line sent once", async () => {
    const t = await app({ hook: { translate: (x) => answer(x, [{ gate: "r5-preview" }]) } });
    closers.push(async () => releaseGate("r5-preview"));
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    const p = await t.api(t.f.cookies.stranger, "POST", "/api/settings/preview", {
      base: null,
      change: { runtime: "claude-code" },
    });
    expect(p.statusCode, p.body).toBe(200);
    expect(t.app.meetings!.translationRunning()).toBe(1);
    releaseGate("r5-preview");
    await t.app.meetings!.translationIdle();
    for (let i = 0; i < 3; i++) {
      releaseGate("r5-preview");
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    const ids = sentIds(t);
    expect(ids.filter((l) => l === "1.0")).toEqual(["1.0"]);
    expect(ids.filter((l) => l === "2.0").length).toBeLessThanOrEqual(1 + 1); // its line once, maybe as context once
    const lines = turns(t).flatMap(
      (x) => (JSON.parse(x.input.trim().split("\n")[1]!) as { lines: { id: string }[] }).lines,
    );
    expect(new Set(lines.map((l) => l.id)).size).toBe(lines.length);
  });
});

describe("P2-3 (RC4): a recorded limit follows the store — its release too", () => {
  it("a limit answered, then a passed test on Haiku clears it: translation goes on", async () => {
    let first = true;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x) => {
          if (!first) return answer(x);
          first = false;
          return [{ limit: "한도", resetsAt: t.clock.t + 3_600_000 }];
        },
      },
    });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const store = t.app.connections!.store;
    expect(store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).not.toBeNull();
    expect((await t.view(id)).translation).toMatchObject({ reason: "meeting_translation_limited" });
    // A passed connection test on Haiku (its evidence) ends the limit in the store.
    store.clearLimits(c.personal, { model: MEETING_TRANSLATION_MODEL, startedAt: t.clock.t + 1 });
    expect(store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).toBeNull();
    expect((await t.view(id)).translation).toMatchObject({ available: true, reason: null });
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBeGreaterThan(1);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.any(String) });
  });
});

describe("P2-4 (RC4): no line to send — no wait on a limit", () => {
  it("source and target both Korean, the connection at its limit: after the end, translation is not active", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { sourceLang: "ko", targetLang: "ko" });
    t.app.connections!.store.recordLimit(
      c.personal,
      `model:${MEETING_TRANSLATION_MODEL}`,
      t.clock.t + 3_600_000,
      t.clock.t - 1,
    );
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect((await t.view(id)).translation).toMatchObject({ active: false });
    expect(turns(t)).toEqual([]);
  });
});

void L;
