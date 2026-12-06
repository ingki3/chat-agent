import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { closers } from "./helpers/meeting-app.js";
import {
  answer,
  app,
  connect,
  create,
  feed,
  inFlight,
  MODELS,
  rows,
  shown,
  turns,
  upload,
  type App,
} from "./helpers/translation-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * 회의록 모드 실시간 번역 (#287) — PR #289 RF (사용자 결정: 번역 연결 고정): translation is pinned to the Claude
 * connection selected when it was turned on and follows nothing else; one check of the current state before a batch,
 * right before its turn and inside its answer's write; the pinned connection gone or its key replaced halts it for good,
 * a permission, a policy or a limit only holds it. FakeRuntime and synthetic values only — never a real model.
 */

const halted = (t: App, id: string) => t.app.meetings!.get(id)!.translationHalted;
const sessions = (t: { rt: FakeRuntime }) =>
  t.rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL);

describe("RF1: pinned to the connection selected when it was turned on", () => {
  it("the admin's initial defaults move the minutes to Codex: translation goes on, on the pinned Claude connection", async () => {
    const claude = new FakeRuntime({ runTools: true, models: MODELS });
    const runtimes = new RuntimeRegistry();
    runtimes.register(claude);
    runtimes.register(
      new FakeRuntime({
        id: "codex",
        runTools: true,
        models: [{ id: "fake-codex", label: "C", efforts: [] }],
      }),
    );
    const t = await app({ rt: claude, runtimes });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    t.db.$client
      .prepare("update conversations set runtime = null, model = null, effort = null where id = ?")
      .run(id);
    const r = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/defaults`, {
      defaults: { runtime: "codex", models: { codex: { model: "fake-codex", effort: null } } },
    });
    expect(r.statusCode, r.body).toBe(200);
    await feed(t, m, [3]);
    expect(halted(t, id)).toBeNull();
    expect(turns(t).length).toBeGreaterThan(before);
    expect((await shown(t, id))["3.0"]).toMatchObject({ text: expect.any(String) });
  });

  it("공용으로 쓰기 turned on and off: every batch on the personal connection pinned", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const s = (useShared: boolean) =>
      t.api(t.f.cookies.owner, "PUT", `/api/conversations/${id}/settings`, { useShared });
    expect((await s(true)).statusCode).toBe(200);
    await feed(t, m, [3]);
    expect((await s(false)).statusCode).toBe(200);
    await feed(t, m, [4]);
    expect(sessions(t).length).toBeGreaterThan(2);
    expect(sessions(t).every((x) => x.connectionId === c.personal)).toBe(true);
    expect(halted(t, id)).toBeNull();
  });
});

describe("RF2: the pinned connection gone or its key replaced — halted for good, nothing sent", () => {
  for (const how of ["removed", "its key replaced"] as const)
    it(`the pinned connection ${how}: halted(connection), nothing more sent, turning on again refused`, async () => {
      const t = await app({ needsConnection: true });
      const c = connect(t);
      const m = await create(t, { targetLang: "en" });
      const id = m.conversation.id;
      await feed(t, m, [1, 2]);
      const before = turns(t).length;
      const store = t.app.connections!.store;
      if (how === "removed") store.disconnect(c.personal);
      else store.update(c.personal, { secret: `sk-ant-TRANSLATERFKEY${"r".repeat(24)}` });
      await feed(t, m, [3]);
      expect(halted(t, id)).toBe("meeting_translation_connection");
      expect(turns(t)).toHaveLength(before);
      // Never another connection (the shared one is usable all along).
      expect(sessions(t).every((x) => x.connectionId === c.personal)).toBe(true);
      expect((await shown(t, id))["3.0"]).toEqual({ lang: "en", state: "failed" });
      const r = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
        targetLang: "en",
      });
      expect(r.statusCode).toBe(409);
    });

  it("the key replaced while an answer is awaited: the check inside its write refuses it — never stored", async () => {
    const t = await app({
      needsConnection: true,
      hook: { translate: (x) => answer(x, [{ gate: "rf-save" }]) },
    });
    closers.push(async () => releaseGate("rf-save"));
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    t.app.connections!.store.update(c.personal, { secret: `sk-ant-TRANSLATERFSAVE${"s".repeat(24)}` });
    releaseGate("rf-save");
    await t.app.meetings!.translationIdle();
    expect(rows(t, id)).toEqual([]);
    expect(halted(t, id)).toBe("meeting_translation_connection");
  });
});

describe("RF2: a permission, a policy or a limit only holds it — it goes on once that passes", () => {
  it("회의록 모드's permission taken back while it records: the answer awaited dropped; the meeting stopped — translation with it", async () => {
    const t = await app({ hook: { translate: (x) => answer(x, [{ gate: "rf-perm" }]) } });
    closers.push(async () => releaseGate("rf-perm"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    const url = `/api/admin/users/${t.f.users.owner.id}/skills/audio-transcription`;
    expect((await t.api(t.f.cookies.admin, "PUT", url, { enabled: false })).statusCode).toBe(200);
    releaseGate("rf-perm");
    await t.app.meetings!.translationIdle();
    expect(rows(t, id)).toEqual([]);
    const before = turns(t).length;
    // The meeting's own rule stops it (meeting_not_allowed); its translation ends with it.
    await t.idle();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(before);
    expect(t.app.meetings!.get(id)!.status).toBe("stopped");
    expect(halted(t, id)).toBe("meeting_not_allowed");
  });

  it("회의록 모드's permission taken back after the end, lines still to translate: held, never halted; given back — it goes on", async () => {
    let gate = true;
    const t = await app({
      hook: { translate: (x) => (gate ? answer(x, [{ gate: "rf-perm2" }]) : answer(x)) },
    });
    closers.push(async () => releaseGate("rf-perm2"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await vi.waitFor(async () => {
      t.app.meetings!.wake();
      await t.app.meetings!.idle();
      expect(["done", "failed"]).toContain(t.app.meetings!.get(id)!.status);
    });
    const url = `/api/admin/users/${t.f.users.owner.id}/skills/audio-transcription`;
    expect((await t.api(t.f.cookies.admin, "PUT", url, { enabled: false })).statusCode).toBe(200);
    gate = false;
    releaseGate("rf-perm2");
    await t.app.meetings!.translationIdle();
    // The answer awaited is refused inside its write (RF2); nothing more goes meanwhile.
    expect(rows(t, id)).toEqual([]);
    const before = turns(t).length;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(before);
    expect(halted(t, id)).toBeNull();
    expect((await t.api(t.f.cookies.admin, "PUT", url, { enabled: true })).statusCode).toBe(200);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBeGreaterThan(before);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.any(String) });
    expect(halted(t, id)).toBeNull();
  });

  it("a usage limit on the pinned connection: nothing sent while it lasts; ended — it goes on", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    const store = t.app.connections!.store;
    store.recordLimit(
      c.personal,
      `model:${MEETING_TRANSLATION_MODEL}`,
      Date.now() + 3_600_000,
      Date.now() - 1,
    );
    await feed(t, m, [1, 2]);
    expect(turns(t)).toEqual([]);
    expect((await t.view(id)).translation).toMatchObject({
      reason: "meeting_translation_limited",
      halted: null,
    });
    store.clearLimits(c.personal, { model: MEETING_TRANSLATION_MODEL, startedAt: Date.now() + 1 });
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBeGreaterThan(0);
    expect(sessions(t).every((x) => x.connectionId === c.personal)).toBe(true);
    expect(halted(t, id)).toBeNull();
  });
});
