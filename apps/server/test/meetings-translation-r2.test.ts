import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import type { StartContext } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { closers } from "./helpers/meeting-app.js";
import {
  answer,
  app,
  body,
  connect,
  create,
  feed,
  inFlight,
  L,
  MODELS,
  register,
  rows,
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
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 2: the transcript goes only on the approved connection (the
 * meeting's own changed, a translation turned off and on again), a meeting switched off is never sent again, every
 * permission change stops a batch at once, a job's effort, the start screen's choice, tries per input, a usage limit
 * held in memory, the panel's notice (web) and generations kept only while needed. FakeRuntime, synthetic values only.
 */

/** The translation sessions' connections, in order. */
const used = (t: { rt: FakeRuntime }) =>
  t.rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL).map((x) => x.connectionId);
/** Every line id a translation turn sent (its lines and its context) on a connection. */
const sentOn = (t: { rt: FakeRuntime }, connectionId: string) => {
  const ctxs = t.rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL);
  return turns(t).flatMap((x, i) => {
    if (ctxs[i]?.connectionId !== connectionId) return [];
    const b = JSON.parse(x.input.trim().split("\n")[1]!) as {
      lines: { id: string }[];
      context: { id: string }[];
    };
    return [...b.context, ...b.lines].map((l) => l.id);
  });
};
const put = (t: App, id: string, targetLang: string | null) =>
  t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });

describe("P1 (RF1): the meeting's own settings changed — translation stays on its pinned connection", () => {
  it("공용으로 쓰기 turned on for the meeting: translation goes on, on the personal connection pinned — never the shared one", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect(used(t)).toEqual([c.personal]);
    const s = await t.api(t.f.cookies.owner, "PUT", `/api/conversations/${id}/settings`, { useShared: true });
    expect(s.statusCode, s.body).toBe(200);
    await feed(t, m, [3]);
    // RF1 (was: halted for good): the minutes' destination is not followed — the pin stays.
    expect(used(t).length).toBeGreaterThan(1);
    expect(used(t).every((x) => x === c.personal)).toBe(true);
    expect((await t.view(id)).translation).toMatchObject({ available: true, halted: null });
    expect((await shown(t, id))["3.0"]).toMatchObject({ text: expect.any(String) });
  });
});

describe("P1: off, then on again — each line on the connection approved with its boundary", () => {
  it("a held line approved on the personal connection never goes on the shared one; the new batch's context stays in its approval", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // 2.1 is still held (English, approved on the personal connection).
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    expect((await put(t, id, null)).statusCode).toBe(200);
    t.app.connections!.store.disconnect(c.personal);
    const on = await put(t, id, "ja");
    expect(on.statusCode, on.body).toBe(200);
    expect(
      t.db.$client
        .prepare(
          "select from_seq, from_index, target_lang, connection_id from meeting_translation_targets where meeting_id = ? order by from_seq, from_index",
        )
        .all(id),
    ).toEqual([
      { from_seq: 0, from_index: 0, target_lang: "en", connection_id: c.personal },
      // Off and on again before a new line: the same boundary — now Japanese, approved on the shared connection.
      { from_seq: 2, from_index: 2, target_lang: "ja", connection_id: c.shared },
    ]);
    await feed(t, m, [3, 4]);
    const shared = sentOn(t, c.shared);
    expect(shared.length).toBeGreaterThan(0);
    // Neither 2.1 (released now) nor any line before the new approval went on the shared connection — not even as
    // context.
    for (const l of ["1.0", "2.0", "2.1"]) expect(shared).not.toContain(l);
    const sh = await shown(t, id);
    expect(sh["2.1"]).toEqual({ lang: "en", state: "failed" });
    expect(sh["3.0"]).toMatchObject({ lang: "ja", text: `[ja] ${TEXTS[201]}` });
  });
});

describe("P1: a meeting ended by the switch is never sent again", () => {
  it("failed by the switch during its final pass: a later registration removes its stale translations, sends nothing", async () => {
    let release!: () => void;
    const finalBlock = new Promise<void>((r) => (release = r));
    closers.push(() => release());
    const value = "zzSYNTHr2switchedValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const t = await app({ texts, script: { finalBlock } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    // The tail and the end run; the final pass then waits (held) — not awaited here.
    void t.app.meetings!.idle().catch(() => undefined);
    await vi.waitFor(() => expect(t.app.meetings!.get(id)!.status).toBe("finalizing"));
    t.app.meetings!.setEnabled(false);
    await vi.waitFor(() =>
      expect(t.app.meetings!.get(id)).toMatchObject({ status: "failed", errorCode: "meeting_switched_off" }),
    );
    release();
    t.app.meetings!.setEnabled(true);
    const before = turns(t).length;
    register(value);
    await t.app.storedRescrub!.idle();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBe(before);
    expect(JSON.stringify(rows(t, id))).not.toContain(value);
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}`)).not.toContain("1.0");
  });
});

describe("P2: the effort a job uses is checked right before it is sent", () => {
  it("the admin allows only another effort while the session opens: nothing is sent at the old one", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const efforts: (string | null | undefined)[] = [];
    class Slow extends FakeRuntime {
      override async start(ctx: StartContext) {
        if (ctx.model === MEETING_TRANSLATION_MODEL) await hold;
        const s = await super.start(ctx);
        const turn = s.turn.bind(s);
        s.turn = (input) => {
          if (input.model === MEETING_TRANSLATION_MODEL) efforts.push(input.effort);
          return turn(input);
        };
        return s;
      }
    }
    const t = await app({ rt: new Slow({ runTools: true, models: MODELS }) });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    // Haiku's default effort is `low`; only `medium` is allowed now.
    t.app.connections!.store.setPolicy(t.f.users.owner.id, {
      runtime: "claude-code",
      allowed: true,
      models: "all",
      efforts: ["medium"],
      allowPersonal: true,
      allowShared: true,
    });
    release();
    await t.app.meetings!.translationIdle();
    // RC4: the policy's write tells the translator (an approvals change): the job begun at `low` is stopped before it
    // sends; the lines go again at the effort allowed now — never at `low`.
    expect(efforts).not.toContain("low");
    expect(efforts.every((e) => e === "medium")).toBe(true);
  });
});

describe("P2: the start screen asks for the chip's own choice", () => {
  it("the personal connection's Haiku at its limit, the shared one free: 공용으로 쓰기 can be translated", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    t.app.connections!.store.recordLimit(
      c.personal,
      `model:${MEETING_TRANSLATION_MODEL}`,
      t.clock.t + 3_600_000,
      t.clock.t - 1,
    );
    const ask = async (q: string) =>
      (await t.api(t.f.cookies.owner, "GET", `/api/meetings${q}`)).json().translation;
    expect(await ask("?runtime=claude-code&model=fake-large&useShared=0")).toEqual({
      available: false,
      reason: "meeting_translation_limited",
    });
    expect(await ask("?runtime=claude-code&model=fake-large&useShared=1")).toEqual({
      available: true,
      reason: null,
    });
    expect(await ask("?runtime=codex")).toEqual({ available: false, reason: "meeting_translation_runtime" });
    expect((await t.api(t.f.cookies.owner, "GET", "/api/meetings?x=1")).statusCode).toBe(400);
    // The start with that choice is made with translation (its approval: the shared connection).
    const made = await create(t, {
      settings: { runtime: "claude-code", model: "fake-large", useShared: true },
      targetLang: "en",
    });
    expect(t.app.meetings!.get(made.conversation.id)!.translationConnectionId).toBe(c.shared);
  });
});

describe("#724: a start in a used conversation is translated only on the connection choice its page showed", () => {
  const here = async (t: App) => {
    const api = (method: "GET" | "POST" | "PUT", path: string, body?: object) =>
      t.api(t.f.cookies.owner, method, path, body);
    const { id } = (
      await api("POST", "/api/conversations", {
        runtime: "claude-code",
        model: "fake-large",
        useShared: false,
      })
    ).json<{ id: string }>();
    const start = (useShared?: boolean | null, targetLang: string | null = "en") =>
      api("POST", `/api/conversations/${id}/meeting`, { targetLang, useShared });
    const choose = async (useShared: boolean) => {
      const r = await api("PUT", `/api/conversations/${id}/settings`, { useShared });
      expect(r.statusCode, r.body).toBe(200);
    };
    const all = () =>
      ["conversations", "messages", "meetings", "meeting_translation_targets"].map((table) =>
        t.db.$client.prepare(`select * from ${table}`).all(),
      );
    return { id, start, choose, all };
  };

  for (const shown of [false, true])
    it(`${shown ? "공용으로 쓰기" : "개인"} shown and not so: refused, nothing made; shown as it is: sent only there`, async () => {
      const t = await app({ needsConnection: true });
      const c = connect(t);
      const { id, start, choose, all } = await here(t);
      await choose(!shown);
      const before = all();
      for (const said of [shown, null, undefined]) {
        const r = await start(said);
        expect([r.statusCode, r.json().error]).toEqual([409, "meeting_connection_changed"]);
      }
      expect(all()).toEqual(before);
      expect(used(t)).toEqual([]);
      const made = await start(!shown);
      expect(made.statusCode, made.body).toBe(201);
      await choose(shown);
      await feed(t, made.json(), [1, 2]);
      expect(t.app.meetings!.get(id)!.translationConnectionId).toBe(shown ? c.personal : c.shared);
      expect(new Set(used(t))).toEqual(new Set([shown ? c.personal : c.shared]));
    });

  it("no translation asked for: the choice is not asked about", async () => {
    const t = await app({ needsConnection: true });
    connect(t);
    const { start, choose } = await here(t);
    await choose(true);
    expect((await start(false, null)).statusCode).toBe(201);
  });
});

describe("P2: tries are counted per input", () => {
  it("three batches dropped by three registrations never use up the tries of the masked line sent next", async () => {
    const values = ["zzSYNTHr2triesOne", "zzSYNTHr2triesTwo", "zzSYNTHr2triesThree"];
    const texts = { ...TEXTS, 100: `${values.join(" ")} ${"가".repeat(140)}` };
    let n = 0;
    const t = await app({
      texts,
      hook: { translate: (x) => (++n <= 3 ? answer(x, [{ gate: `r2-tries-${n}` }]) : answer(x)) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    for (let i = 1; i <= 3; i++) {
      await inFlight(t, i);
      register(values[i - 1]!);
      releaseGate(`r2-tries-${i}`);
      await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(0));
      t.app.meetings!.wake();
    }
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(4);
    const sh = await shown(t, id);
    expect(sh["1.0"]).toMatchObject({ lang: "en", text: expect.stringContaining("[숨김]") });
    for (const v of values) expect(JSON.stringify(sh)).not.toContain(v);
  });
});

describe("P2: a usage limit is held in memory first", () => {
  it("its record cannot be written: nothing more is sent until it passes; the record is written once it can be", async () => {
    let first = true;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x): FakeStep[] => {
          if (!first) return answer(x);
          first = false;
          return [{ limit: "한도", resetsAt: t.clock.t + 3_600_000 }];
        },
      },
    });
    const c = connect(t);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r2_fail_limit BEFORE INSERT ON connection_limits BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r2_fail_limit"));
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2, 3]);
    for (let i = 0; i < 6; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(turns(t)).toHaveLength(1);
    expect(t.app.connections!.store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).toBeNull();
    expect((await t.view(m.conversation.id)).translation).toMatchObject({
      reason: "meeting_translation_limited",
    });
    t.db.$client.exec("DROP TRIGGER r2_fail_limit");
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(t.app.connections!.store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).not.toBeNull();
    expect(turns(t)).toHaveLength(1);
  });
});

describe("P3: generations kept only while something may come late", () => {
  it("a meeting never translated keeps nothing; a translated one keeps nothing once stopped and its batch settled", async () => {
    const t = await app({ hook: { translate: (x) => answer(x, [{ gate: "r2-gens" }]) } });
    const plain = await create(t);
    await upload(t, plain, [1]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${plain.conversation.id}/stop`, { reason: "user" });
    await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${plain.conversation.id}`);
    expect(t.app.meetings!.translationTracked()).toEqual({ active: 0, gens: 0, jobs: 0, unsaved: 0 });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${m.conversation.id}/stop`, { reason: "user" });
    releaseGate("r2-gens");
    await t.app.meetings!.translationIdle();
    await vi.waitFor(() =>
      expect(t.app.meetings!.translationTracked()).toEqual({ active: 0, gens: 0, jobs: 0, unsaved: 0 }),
    );
  });
});

void body;
void L;
