import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseGate } from "../src/runtime/fake.js";
import { closers } from "./helpers/meeting-app.js";
import {
  answer,
  answerWith,
  app,
  connect,
  create,
  feed,
  joinedRows,
  joinedShown,
  L,
  register,
  rows,
  shown,
  TEXTS,
  turns,
  type App,
} from "./helpers/translation-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 4, RB1–RB6: two states only (`active` / `halted`), halts decided
 * in memory first, a revoked approval's lines 번역 실패 (done too), one masking of what is returned (the words too),
 * re-approval on screen (web). FakeRuntime and synthetic values only — never a real model.
 */

const put = (t: App, id: string, targetLang: string | null) =>
  t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
const halted = (t: App, id: string) => t.app.meetings!.get(id)!.translationHalted;
const settings = (t: App, id: string, useShared: boolean) =>
  t.api(t.f.cookies.owner, "PUT", `/api/conversations/${id}/settings`, { useShared });
const policy = (t: App, o: { models?: "all" | string[]; efforts?: "all" | string[] }) =>
  t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/runtime-policies`, {
    items: [
      {
        runtime: "claude-code",
        allowed: true,
        models: o.models ?? "all",
        efforts: o.efforts ?? "all",
        allowPersonal: true,
        allowShared: true,
      },
    ],
  });
/** The texts a response returns, joined in order (its words, or its translations). */
const joinedWords = (tr: Awaited<ReturnType<App["transcript"]>>) =>
  tr.pieces.flatMap((p) => p.segments.map((s) => s.text)).join("");
const joinedTranslations = (tr: Awaited<ReturnType<App["transcript"]>>) =>
  tr.pieces
    .flatMap((p) =>
      p.segments.map((s) => (s.translation && "text" in s.translation ? s.translation.text : "")),
    )
    .join("");

describe("RB4: what a response returns is masked as returned", () => {
  it("`?since=` returns pieces 1 and 3 only: their translations never join into a known value", async () => {
    const value = "zzSYNTHr4sinceValue";
    const other = "zzSYNTHr4otherValue";
    register(value);
    const t = await app({
      limits: { lines: 1, context: 0 },
      hook: {
        translate: (x) =>
          answerWith(x, {
            "1.0": `앞 ${other} ${value.slice(0, 9)}`,
            "3.0": `${value.slice(9)} ${other} 뒤`,
          }),
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3, 4]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    const f0 = await t.transcript(id);
    // A value only 1.0's and 3.0's translations hold: those two pieces change (RD3: a registration now raises every
    // piece of a translated meeting — was: only 1 and 3 came).
    register(other);
    const since = await t.transcript(id, f0.version);
    expect(since.pieces.map((p) => p.seq)).toEqual([1, 2, 3, 4]);
    expect(joinedTranslations(since)).not.toContain(value);
    expect(joinedTranslations(since)).toContain("[숨김]");
  });

  it("the words too (a fault of the base fixed here): `?since=` pieces 1 and 3 never join into a known value", async () => {
    const value = "zzSYNTHr4wordsValue";
    const other = "zzSYNTHr4wordsOther";
    register(value);
    const texts = {
      ...TEXTS,
      100: `${L("첫째")} ${other} ${value.slice(0, 9)}`,
      201: `${value.slice(9)} ${other} ${L("넷째")}`,
    };
    const t = await app({ texts });
    const m = await create(t);
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    const f0 = await t.transcript(id);
    register(other);
    await t.app.storedRescrub!.idle();
    const since = await t.transcript(id, f0.version);
    expect(since.pieces.map((p) => p.seq)).toEqual([1, 3]);
    expect(joinedWords(since)).not.toContain(value);
    expect(joinedWords(await t.transcript(id))).not.toContain(value);
  });

  it("the rescrub after a failed removal: once the stale middle row goes, the rows left side by side are masked whole", async () => {
    const value = "zzSYNTHr4rescrubValue";
    const inB = "zzSYNTHr4rescrubMiddle";
    register(value);
    const texts = { ...TEXTS, 101: `${inB} ${"가".repeat(140)}` };
    const t = await app({
      texts,
      limits: { lines: 1, context: 0 },
      hook: {
        translate: (x) => answerWith(x, { "1.0": `앞 ${value.slice(0, 9)}`, "2.1": `${value.slice(9)} 뒤` }),
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    expect(joinedRows(t, id)).not.toContain(value);
    // The registration's own removal fails once; the background rescrub (its new value only) removes it later.
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r4_fail_del BEFORE DELETE ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    register(inB);
    t.db.$client.exec("DROP TRIGGER r4_fail_del");
    await t.app.storedRescrub!.idle();
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}`)).not.toContain("2.0");
    expect(joinedRows(t, id)).not.toContain(value);
    expect(joinedShown(await shown(t, id))).not.toContain(value);
  });
});

describe("RB1, RB2: halts for good", () => {
  it("the switch off while only the last lines are translated (minutes done): halted for good, never sent again", async () => {
    const value = "zzSYNTHr4switchValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    let hold = false;
    const t = await app({
      texts,
      hook: { translate: (x) => (hold ? answer(x, [{ gate: "r4-switch" }]) : undefined) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    hold = true;
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    expect((await t.settle(id))?.status).toBe("done");
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    t.app.meetings!.setEnabled(false);
    expect(halted(t, id)).toBe("meeting_switched_off");
    hold = false;
    releaseGate("r4-switch");
    t.app.meetings!.setEnabled(true);
    const before = turns(t).length;
    register(value);
    await t.app.storedRescrub!.idle();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBe(before);
  });

  it("a halt whose write fails once is held in memory: nothing is sent meanwhile; written on a later pass", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r4_fail_halt BEFORE UPDATE OF translation_halted ON meetings BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r4_fail_halt"));
    // RF2 (was: to the shared connection and back): the pinned key replaced — a halt for good, its write failing.
    t.app.connections!.store.update(c.personal, { secret: `sk-ant-TRANSLATER4HALT${"h".repeat(24)}` });
    t.app.meetings!.wake();
    expect(halted(t, id)).toBeNull();
    const before = turns(t).length;
    await feed(t, m, [3]);
    expect(turns(t).length).toBe(before);
    expect((await t.view(id)).translation).toMatchObject({ halted: "meeting_translation_connection" });
    t.db.$client.exec("DROP TRIGGER r4_fail_halt");
    t.app.meetings!.wake();
    expect(halted(t, id)).toBe("meeting_translation_connection");
  });
});

describe("RB1: the destination's identity apart from limits and policy", () => {
  it("off, then to another connection and back, then on: the held line of the first approval is never sent", async () => {
    const t = await app({ needsConnection: true });
    connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await put(t, id, null)).statusCode).toBe(200);
    expect((await settings(t, id, true)).statusCode).toBe(200);
    expect((await settings(t, id, false)).statusCode).toBe(200);
    expect((await put(t, id, "en")).statusCode).toBe(200);
    await feed(t, m, [3]);
    const sent = turns(t)
      .slice(1)
      .flatMap((x) => {
        const b = JSON.parse(x.input.trim().split("\n")[1]!) as {
          lines: { id: string }[];
          context: { id: string }[];
        };
        return [...b.lines, ...b.context].map((l) => l.id);
      });
    expect(sent).not.toContain("2.1");
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "failed" });
  });

  it("every effort taken away (RF2: not a halt): nothing sent meanwhile; restored — it goes on", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    expect((await policy(t, { efforts: [] })).statusCode).toBe(200);
    await feed(t, m, [3]);
    // RF2 (was: halted(policy) for good): not now — nothing written, nothing sent.
    expect(halted(t, id)).toBeNull();
    expect(turns(t)).toHaveLength(before);
    expect((await t.view(id)).translation).toMatchObject({
      available: false,
      reason: "meeting_translation_model",
      halted: null,
    });
    expect((await policy(t, {})).statusCode).toBe(200);
    await feed(t, m, [4]);
    expect(turns(t).length).toBeGreaterThan(before);
    expect((await shown(t, id))["3.0"]).toMatchObject({ text: expect.any(String) });
  });

  it("Haiku taken away and the meeting ended normally (RF2: not a halt): given back, its last lines are translated", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await policy(t, { models: ["fake-large"] })).statusCode).toBe(200);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(1);
    // Waiting (its stream stays open for them), never halted.
    expect((await t.view(id)).translation).toMatchObject({ active: true, halted: null });
    expect((await policy(t, {})).statusCode).toBe(200);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBeGreaterThan(1);
    const sh = await shown(t, id);
    expect(sh["2.1"]).toMatchObject({ text: expect.any(String) });
    expect(sh["2.2"]).toMatchObject({ text: expect.any(String) });
    expect((await t.view(id)).translation).toMatchObject({ active: false, halted: null });
  });
});

describe("RB3: a revoked approval's lines", () => {
  it("a line translated before its approval was revoked (its key replaced — RF2) says 번역 실패", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: `[en] ${TEXTS[100]}` });
    t.app.connections!.store.update(c.personal, { secret: `sk-ant-TRANSLATER4REVOKE${"v".repeat(24)}` });
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "failed" });
  });
});

describe("RB1: a limit belongs to the connection and its credential", () => {
  it("a limit answered (its record failing) does not follow the connection to a replaced key", async () => {
    let first = true;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x) => {
          if (!first) return answer(x);
          first = false;
          return [{ limit: "한도", resetsAt: Date.now() + 3_600_000 }];
        },
      },
    });
    const c = connect(t);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r4_fail_limit BEFORE INSERT ON connection_limits BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r4_fail_limit"));
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const ask = async () =>
      (
        await t.api(
          t.f.cookies.owner,
          "GET",
          "/api/meetings?runtime=claude-code&model=fake-large&useShared=0",
        )
      ).json().translation;
    expect(await ask()).toEqual({ available: false, reason: "meeting_translation_limited" });
    const store = t.app.connections!.store;
    store.update(c.personal, { secret: `sk-ant-TRANSLATEREPLACEDR4${"q".repeat(24)}` });
    store.setTestResult(c.personal, "passed", "ok", 2);
    expect(await ask()).toEqual({ available: true, reason: null });
  });
});
