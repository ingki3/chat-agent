import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import { safeTranslationTurn } from "../src/meetings/translate.js";
import { releaseGate } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { closers, start } from "./helpers/meeting-app.js";
import {
  answer,
  app,
  connect,
  create,
  feed,
  inFlight,
  register,
  rows,
  runtime,
  shown,
  TEXTS,
  turns,
  upload,
} from "./helpers/translation-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 9: the turn checked exactly as sent (JSON included), an older
 * key's late limit dropped, a hold at the write counting no try, a restart during the final pass never halting a
 * translation that was done, and no translation halt for a meeting never translated. FakeRuntime and synthetic values
 * only — never a real model.
 */

describe("P1-1: the turn checked exactly as it is sent", () => {
  it("a value made by JSON's escaping (a backslash before a quote) never goes in a turn, nor is stored", async () => {
    const phrase = 'Example"NineMarkerR9';
    const registered = JSON.stringify(phrase).slice(1, -1);
    expect(registered).not.toBe(phrase);
    const t = await app({ texts: { ...TEXTS, 100: phrase + "가".repeat(160) } });
    const m = await create(t, { targetLang: "en" });
    register(registered);
    await feed(t, m, [1, 2]);
    expect(turns(t).length).toBeGreaterThan(0);
    for (const x of turns(t)) expect(x.input).not.toContain(registered);
    // Sent masked: the line went (its words in the turn), its translation stored.
    expect(turns(t).some((x) => x.input.includes("NineMarkerR9") || x.input.includes("[숨김]"))).toBe(true);
    const stored = t.db.$client
      .prepare("select count(*) as n from meeting_translations where meeting_id = ? and instr(text, ?) > 0")
      .get(m.conversation.id, registered) as { n: number };
    expect(stored.n).toBe(0);
  });

  it("a value across two fields (no field holds it): the batch is not sent", () => {
    const line = (seq: number, index: number, text: string) => ({
      seq,
      index,
      text,
      lang: "ko" as const,
      released: true,
    });
    const p = {
      source: "ko" as const,
      target: "en" as const,
      context: [],
      lines: [line(1, 0, "alpha"), line(1, 1, "omega")],
    };
    const plain = safeTranslationTurn(p, knownSecrets);
    expect(plain).toBeDefined();
    // Spans the end of one line's field and the start of the next one's.
    const across = 'alpha"},{"id":"1.1","text":"omega';
    register(across);
    expect(safeTranslationTurn(p, knownSecrets)).toBeUndefined();
  });
});

describe("P2-1: an older key's late limit is dropped", () => {
  it("the key replaced (and tested) while a batch waited, its limit answered after: the new key is not limited", async () => {
    const t = await app({
      needsConnection: true,
      hook: { translate: () => [{ gate: "r9-key" }, { limit: "limit", resetsAt: t.clock.t + 3_600_000 }] },
    });
    closers.push(async () => releaseGate("r9-key"));
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    const store = t.app.connections!.store;
    store.update(c.personal, { secret: `sk-ant-TRANSLATER9NEWKEY${"v".repeat(24)}` });
    store.setTestResult(c.personal, "passed", "ok", 2);
    releaseGate("r9-key");
    // Its answer handled before any pass judges the meeting again (no wake).
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(0));
    await new Promise((r) => setTimeout(r, 20));
    expect(store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).toBeNull();
    expect(t.app.meetings!.translationAccess(t.f.users.owner.id, null)).toEqual({
      available: true,
      reason: null,
    });
  });
});

describe("P2-2: a hold at the write counts no try", () => {
  it("three valid answers each held at their write by a limit: the line is not 번역 실패 — sent again once it passes", async () => {
    let gate = 0;
    const t = await app({
      needsConnection: true,
      hook: { translate: (x) => answer(x, [{ gate: `r9-wait-${++gate}` }]) },
    });
    for (let i = 1; i <= 4; i++) closers.push(async () => releaseGate(`r9-wait-${i}`));
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    const store = t.app.connections!.store;
    for (let i = 1; i <= 3; i++) {
      await inFlight(t, i);
      store.recordLimit(c.personal, `model:${MEETING_TRANSLATION_MODEL}`, t.clock.t + 3_600_000, t.clock.t);
      releaseGate(`r9-wait-${i}`);
      await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(0));
      expect(rows(t, id)).toHaveLength(0);
      store.clearLimits(c.personal, { model: MEETING_TRANSLATION_MODEL, startedAt: t.clock.t + 1 });
      t.app.meetings!.wake();
    }
    expect((await shown(t, id))["1.0"]).not.toEqual({ lang: "en", state: "failed" });
    await inFlight(t, 4);
    releaseGate("r9-wait-4");
    await t.app.meetings!.translationIdle();
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.any(String) });
  });
});

describe("P2-3: a restart during the final pass never halts a translation that was done", () => {
  it("every line translated, the app restarted while the speakers were set: not halted; a late registration only removes the stale ones (#297: not sent again)", async () => {
    const t = await app({ script: { finalBlock: new Promise<void>(() => {}) } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await vi.waitFor(() => {
      t.app.meetings!.wake();
      expect(t.app.meetings!.get(id)?.status).toBe("finalizing");
    });
    await t.app.meetings!.translationIdle();
    expect((await t.view(id)).translation?.active).toBe(false);
    expect(Object.values(await shown(t, id)).every((s) => "text" in s)).toBe(true);
    await t.app.close();
    closers.pop();
    const rt = runtime({});
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: rt,
      script: { texts: TEXTS },
      translation: { backoffMs: 0, early: false },
    });
    await later.idle();
    expect(later.app.meetings!.get(id)?.translationHalted).toBeNull();
    register(TEXTS[100]!.slice(0, 14));
    await later.app.storedRescrub!.idle();
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    // #297 (the approved restart rule): a meeting of an earlier start is never translated again here — the line's
    // stale translation is removed, nothing is sent.
    expect(rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL)).toEqual([]);
    expect("text" in ((await shown({ ...later, rt } as never, id))["1.0"] ?? {})).toBe(false);
  });
});

describe("P3-1: a meeting never translated has no translation halt", () => {
  it("stopped without ever turning translation on: `halted` null", async () => {
    const t = await app();
    const m = await create(t);
    const id = m.conversation.id;
    expect(t.app.meetings!.get(id)?.translationPinned).toBe(false);
    const r = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    expect(r.statusCode).toBe(200);
    expect(t.app.meetings!.get(id)?.translationHalted).toBeNull();
    expect((await t.view(id)).translation).toMatchObject({ targetLang: null, halted: null });
  });
});
