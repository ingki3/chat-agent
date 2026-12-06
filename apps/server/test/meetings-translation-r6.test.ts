import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL, type MeetingTranscript } from "@agentlee/shared";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { closers, start } from "./helpers/meeting-app.js";
import {
  answer,
  answerWith,
  app,
  body,
  connect,
  create,
  feed,
  inFlight,
  joinedDisplay,
  MODELS,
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
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 6, RD1–RD6: turning off revokes every approval, every write of
 * where runs go raises the approval epoch (and only a write that changed something), a registration raises every piece
 * of a translated meeting, the start's judgment held until made and asking the plan's own "line still to send", a
 * usage limit kept in memory until it is over, and an ended meeting's halt said on screen (web). FakeRuntime and
 * synthetic values only — never a real model.
 */

const put = (t: App, id: string, targetLang: string | null) =>
  t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
const halted = (t: App, id: string) => t.app.meetings!.get(id)!.translationHalted;
const policy = (t: App, o: { models?: "all" | string[]; allowPersonal?: boolean }) =>
  t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/runtime-policies`, {
    items: [
      {
        runtime: "claude-code",
        allowed: true,
        models: o.models ?? "all",
        efforts: "all",
        allowPersonal: o.allowPersonal ?? true,
        allowShared: true,
      },
    ],
  });
const sentOn = (t: { rt: FakeRuntime }, connectionId: string) => {
  const ctxs = t.rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL);
  return turns(t).flatMap((x, i) =>
    ctxs[i]?.connectionId === connectionId
      ? (JSON.parse(x.input.trim().split("\n")[1]!) as { lines: { id: string }[] }).lines.map((l) => l.id)
      : [],
  );
};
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
async function ended(t: App, id: string) {
  await vi.waitFor(async () => {
    t.app.meetings!.wake();
    await t.app.meetings!.idle();
    expect(["done", "failed"]).toContain(t.app.meetings!.get(id)!.status);
  });
}
/** A full read with an incremental read applied (its pieces replace those of the same `seq`). */
const applied = (full: MeetingTranscript, since: MeetingTranscript): MeetingTranscript => ({
  ...since,
  pieces: full.pieces.map((p) => since.pieces.find((q) => q.seq === p.seq) ?? p),
});

describe("P1-1 (RD3, RE1): a late registration in a translated meeting — `?since=` reads as a full read", () => {
  it("a value split between a line's end and its translation's start, registered late: `?since=` masks it as a full read", async () => {
    const value = "zzSYNTHr6lateSplit";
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
    expect(joinedDisplay(f0)).toContain(value);
    register(value);
    const f1 = await t.transcript(id);
    // RE1 (was: every piece's version raised): a translated meeting's `?since=` is the whole transcript.
    const since = await t.transcript(id, f0.version);
    expect(joinedDisplay(f1)).not.toContain(value);
    // What a consumer of `?since=` shows is what a full read shows.
    expect(joinedDisplay(applied(f0, since))).toBe(joinedDisplay(f1));
  });
});

describe("P1-2, P2-1 (RD1): turning off revokes every approval", () => {
  it("off on A, a policy that leaves only B, restored, on again: the held line of A's approval never goes", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await put(t, id, null)).statusCode).toBe(200);
    expect(boundaries(t, id)[0]!.revoked).toBe("meeting_translation_off");
    expect((await policy(t, { models: ["fake-large"], allowPersonal: false })).statusCode).toBe(200);
    expect((await policy(t, {})).statusCode).toBe(200);
    expect((await put(t, id, "en")).statusCode).toBe(200);
    await feed(t, m, [3]);
    expect(sentOn(t, c.personal).filter((l) => l === "2.1")).toEqual([]);
    const sh = await shown(t, id);
    // What was translated stays shown; the line held when it was turned off: 번역 실패.
    expect(sh["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
    expect(sh["2.1"]).toEqual({ lang: "en", state: "failed" });
    expect(sh["3.0"]).toMatchObject({ text: expect.any(String) });
    // One new boundary from the next line, the only one in force.
    expect(boundaries(t, id).filter((b) => b.target_lang && b.revoked === null)).toHaveLength(1);
  });

  it("off, Haiku taken away for a pass and given back: nothing of the old approval waits to go (번역 실패)", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = turns(t).length;
    expect((await put(t, id, null)).statusCode).toBe(200);
    expect((await policy(t, { models: ["fake-large"] })).statusCode).toBe(200);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect((await policy(t, {})).statusCode).toBe(200);
    await feed(t, m, [3]);
    expect(turns(t)).toHaveLength(before);
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "failed" });
    expect(halted(t, id)).toBeNull();
    expect((await t.view(id)).translation).toMatchObject({ available: true, targetLang: null });
  });
});

describe("P1-3, P2-2 (RD2): every write of where runs go raises the approval epoch — only one that changed something", () => {
  it("the inputs of `decideRun` and their writes, one by one (a read never)", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    const store = t.app.connections!.store;
    const epoch = () => t.app.meetings!.translationEpoch();
    const defaults = {
      runtime: "claude-code",
      models: { "claude-code": { model: "fake-large", effort: null } },
    };
    // [input of decideRun, the write] — each must raise the epoch.
    const writes: [string, () => Promise<unknown> | unknown][] = [
      [
        "conversation settings",
        () => t.api(t.f.cookies.owner, "PUT", `/api/conversations/${id}/settings`, { useShared: true }),
      ],
      ["the user's defaults", () => t.api(t.f.cookies.owner, "PUT", "/api/settings/defaults", { defaults })],
      [
        "the admin's initial defaults (setInitialDefaults)",
        () =>
          t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/defaults`, { defaults }),
      ],
      ["the runtime policy", () => policy(t, {})],
      [
        "a connection (credential)",
        () => store.update(c.personal, { secret: `sk-ant-TRANSLATER6KEY${"k".repeat(24)}` }),
      ],
      ["a connection (test result)", () => store.setTestResult(c.personal, "passed", "ok", 2)],
      ["a connection (first expiry)", () => store.markExpired(c.shared, 1)],
      ["a connection (disconnect)", () => store.disconnect(c.shared)],
      ["the user's access (role)", () => t.app.users!.setRole(t.f.users.owner.id, t.f.users.owner.role)],
    ];
    for (const [name, write] of writes) {
      const e0 = epoch();
      const r = await write();
      if (r && typeof r === "object" && "statusCode" in r)
        expect((r as { statusCode: number }).statusCode, name).toBeLessThan(300);
      expect(epoch(), name).toBeGreaterThan(e0);
    }
    // Never: a read (the chip's preview, another user's), a conditional write that changed nothing.
    const reads: [string, () => Promise<unknown> | unknown][] = [
      [
        "the chip's preview",
        () =>
          t.api(t.f.cookies.stranger, "POST", "/api/settings/preview", {
            base: null,
            change: { runtime: "claude-code" },
          }),
      ],
      ["an expiry already marked (0 rows)", () => expect(store.markExpired(c.shared, 1)).toBe(false)],
      ["a disconnect already done", () => expect(store.disconnect(c.shared)).toBe(false)],
    ];
    for (const [name, read] of reads) {
      const e0 = epoch();
      await read();
      expect(epoch(), name).toBe(e0);
    }
  });

  it("the admin's initial defaults to Codex and back: halted at the first change — nothing more goes to Claude", async () => {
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
    // A conversation without settings (made while nothing could run) starts from the defaults.
    t.db.$client
      .prepare("update conversations set runtime = null, model = null, effort = null where id = ?")
      .run(id);
    const to = (runtime: string, model: string) =>
      t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/defaults`, {
        defaults: { runtime, models: { [runtime]: { model, effort: null } } },
      });
    expect((await to("codex", "fake-codex")).statusCode).toBe(200);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect((await to("claude-code", "fake-large")).statusCode).toBe(200);
    await feed(t, m, [3]);
    expect(turns(t)).toHaveLength(before);
    expect(halted(t, id)).toBe("meeting_translation_connection");
  });

  it("an expiry reported again for an expired connection: the batch under way goes on, each line sent once", async () => {
    const t = await app({
      needsConnection: true,
      hook: { translate: (x) => answer(x, [{ gate: "r6-expiry" }]) },
    });
    closers.push(async () => releaseGate("r6-expiry"));
    const c = connect(t);
    const store = t.app.connections!.store;
    expect(store.markExpired(c.shared, 1)).toBe(true);
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    expect(store.markExpired(c.shared, 1)).toBe(false);
    expect(t.app.meetings!.translationRunning()).toBe(1);
    for (let i = 0; i < 4; i++) {
      releaseGate("r6-expiry");
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    const lines = turns(t).flatMap((x) => body(x.input).lines.map((l) => l.id));
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines).toContain("1.0");
  });
});

describe("P1-4, P2-3 (RD4): the start's judgment", () => {
  /** The meeting ended with its last line still to send; the app closed while its batch waited. */
  async function cut(o: { failLine?: string } = {}) {
    let gateOn = false;
    const t = await app({
      limits: { lines: 1 },
      hook: {
        translate: (x): FakeStep[] => {
          if (o.failLine && x.includes(`"id":"${o.failLine}"`)) return [{ text: "not json" }];
          if (gateOn && x.includes('"id":"2.1"')) return answer(x, [{ gate: "r6-boot" }]);
          return answer(x);
        },
      },
    });
    closers.push(async () => releaseGate("r6-boot"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    gateOn = !o.failLine;
    await upload(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    if (gateOn)
      await vi.waitFor(() =>
        expect(turns(t).some((x) => body(x.input).lines.some((l) => l.id === "2.1"))).toBe(true),
      );
    await ended(t, id);
    if (!gateOn)
      for (let i = 0; i < 6; i++) {
        t.app.meetings!.wake();
        await t.app.meetings!.translationIdle();
      }
    return { t, id };
  }
  const restart = async (t: App) => {
    await t.app.close();
    closers.pop();
    releaseGate("r6-boot");
    const rt = runtime({});
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: rt,
      script: { texts: TEXTS },
      translation: { backoffMs: 0, lines: 1 },
    });
    return { later, rt };
  };

  it("the start's reads of the translations failing: held (nothing sent, even after a registration) until judged — then halted", async () => {
    const { t, id } = await cut();
    // The next start's reads of the translations fail until the database is healthy again.
    const client = t.db.$client;
    const prepare = client.prepare.bind(client);
    let failed = false;
    let failing = true;
    client.prepare = ((source: string) => {
      if (failing && /from "meeting_translations"/.test(source) && /^select/i.test(source.trim())) {
        failed = true;
        throw new Error("injected read failure");
      }
      return prepare(source);
    }) as typeof client.prepare;
    closers.push(async () => {
      client.prepare = prepare;
    });
    const { later, rt } = await restart(t);
    expect(failed).toBe(true);
    expect(later.app.meetings!.get(id)!.translationHalted).toBeNull();
    // Held meanwhile: not available, nothing made again by a registration.
    expect((await later.view(id)).translation).toMatchObject({ available: false });
    register(`zzSYNTHr6bootHeld${"q".repeat(4)}`);
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    expect(
      rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL && x.conversationId === id),
    ).toEqual([]);
    expect(later.app.meetings!.get(id)!.translationHalted).toBeNull();
    // Healthy again: judged on the next pass — cut by the restart; still nothing sent.
    failing = false;
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    expect(later.app.meetings!.get(id)!.translationHalted).toBe("meeting_interrupted");
    expect(
      rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL && x.conversationId === id),
    ).toEqual([]);
  });

  it("a line whose tries are all spent is finished work: a restart does not halt the meeting", async () => {
    const { t, id } = await cut({ failLine: "2.1" });
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "failed" });
    expect((await t.view(id)).translation).toMatchObject({ active: false });
    const { later } = await restart(t);
    await later.idle();
    expect(later.app.meetings!.get(id)!.translationHalted).toBeNull();
  });
});

describe("P2-4, P2-5 (RD5): a usage limit held in memory until it is over", () => {
  const limited = async () => {
    let first = true;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x): FakeStep[] => {
          if (!first) return answer(x);
          first = false;
          return [{ limit: "한도", resetsAt: Date.now() + 3_600_000 }];
        },
      },
    });
    const c = connect(t);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r6_fail_limit BEFORE INSERT ON connection_limits BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r6_fail_limit"));
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2, 3]);
    return { t, c, m };
  };

  it("its record failing 25 times: still nothing sent while the limit lasts", async () => {
    const { t, m } = await limited();
    for (let i = 0; i < 25; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(turns(t)).toHaveLength(1);
    expect((await t.view(m.conversation.id)).translation).toMatchObject({
      reason: "meeting_translation_limited",
    });
  });

  it("a newer success clears it while its record is unwritten: the record is dropped, translation goes on", async () => {
    const { t, c, m } = await limited();
    const store = t.app.connections!.store;
    store.clearLimits(c.personal, { model: MEETING_TRANSLATION_MODEL, startedAt: t.clock.t + 1 });
    t.db.$client.exec("DROP TRIGGER r6_fail_limit");
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).toBeNull();
    expect((await t.view(m.conversation.id)).translation).not.toMatchObject({
      reason: "meeting_translation_limited",
    });
    expect(turns(t).length).toBeGreaterThan(1);
  });
});
