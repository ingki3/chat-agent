import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import { MIGRATIONS_DIR, openDb } from "../src/db/client.js";
import type { RuntimeTurn, StartContext } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { closers } from "./helpers/meeting-app.js";
import {
  answer,
  answerWith,
  app,
  body,
  connect,
  create,
  feed,
  inFlight,
  joinedRows,
  joinedShown,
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
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 1: the pinned connection (P1), masking across translation lines
 * (P1), the one check before a send and a write (P1), a stop decided before it is written (P1), late registrations
 * after the work ended (P2), `?since=` (P2), Haiku's usage limit (P2), a failed write (P2), the usage of a stopped
 * batch (P2) and the 0042 → 0043 upgrade (P3). FakeRuntime and synthetic values only — never a real model.
 */

describe("P1: the connection approved when translation was turned on is pinned", () => {
  it("its personal connection gone: no batch goes on the shared one; the page says why", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    expect(t.app.meetings!.get(id)).toMatchObject({
      translationPinned: true,
      translationConnectionId: c.personal,
    });
    await feed(t, m, [1, 2]);
    const used = () =>
      t.rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL).map((x) => x.connectionId);
    expect(used()).toEqual([c.personal]);
    t.app.connections!.store.disconnect(c.personal);
    await feed(t, m, [3, 4]);
    // Never the shared one (no automatic switch); the reason shown, nothing pending.
    expect(used()).toEqual([c.personal]);
    expect((await t.view(id)).translation).toMatchObject({
      available: false,
      reason: "meeting_translation_connection",
    });
    // RA2: its lines' approval no longer is where the runs go — 번역 실패 for good (never sent elsewhere).
    expect((await shown(t, id))["3.0"]).toEqual({ lang: "en", state: "failed" });
  });

  it("a batch under way when its connection goes is stopped and its answer never stored", async () => {
    const t = await app({
      needsConnection: true,
      hook: { translate: (x) => answer(x, [{ gate: "r1-pin" }]) },
    });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    t.app.connections!.store.disconnect(c.personal);
    t.app.meetings!.wake();
    releaseGate("r1-pin");
    await t.app.meetings!.translationIdle();
    expect(rows(t, m.conversation.id)).toEqual([]);
  });
});

describe("P1: a known value split over translation lines is masked (stored, shown, rescrubbed)", () => {
  it("across two batches (the earlier batch's last line and the next one's first)", async () => {
    const value = "zzSYNTHr1splitValueAlpha";
    register(value);
    const half = 12;
    const t = await app({
      hook: {
        translate: (x) =>
          answerWith(x, { "2.0": `끝 ${value.slice(0, half)}`, "2.1": `${value.slice(half)} 뒤` }),
      },
    });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2, 3]);
    const id = m.conversation.id;
    // Two batches: 1.0+2.0, then 2.1+3.0.
    expect(turns(t).map((x) => body(x.input).lines.map((l) => l.id))).toEqual([
      ["1.0", "2.0"],
      ["2.1", "3.0"],
    ]);
    expect(joinedRows(t, id)).not.toContain(value);
    expect(joinedRows(t, id)).toContain("[숨김]");
    expect(joinedShown(await shown(t, id))).not.toContain(value);
  });

  it("a line a retry filled later, before a line stored earlier (no luck of the text's end)", async () => {
    const value = "zzSYNTHr1splitValueBeta";
    register(value);
    const cut = 10;
    const calls: string[][] = [];
    const t = await app({
      backoffMs: 1000,
      hook: {
        translate: (x) => {
          const ids = body(x).lines.map((l) => l.id);
          calls.push(ids);
          // 1st batch (1.0, 2.0): 2.0 not answered (a failed try, waiting). 2nd (2.1, 3.0): 2.1 starts with the
          // value's end. 3rd, the retry (2.0): it ends with the value's start — the value split over 2.0 | 2.1.
          const chosen: Record<string, string> =
            calls.length === 1
              ? { "1.0": "[en] 하나" }
              : { "2.1": `${value.slice(cut)} 뒤`, "2.0": `앞 ${value.slice(0, cut)}` };
          return [
            {
              text: JSON.stringify({
                translations: ids.flatMap((i) =>
                  calls.length === 1 && i !== "1.0" ? [] : [{ id: i, text: chosen[i] ?? `[en] ${i}` }],
                ),
              }),
            },
          ];
        },
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    await feed(t, m, [3]);
    t.clock.t += 1500;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(calls).toEqual([["1.0", "2.0"], ["2.1", "3.0"], ["2.0"]]);
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}`)).toEqual([
      "1.0:done",
      "2.0:done",
      "2.1:done",
      "3.0:done",
    ]);
    expect(joinedRows(t, id)).not.toContain(value);
    expect(joinedRows(t, id)).not.toContain(value.slice(cut));
    expect(joinedShown(await shown(t, id))).not.toContain(value.slice(cut));
  });

  it("a value registered after both lines were stored: nothing joined holds it — read at once, stored after the rescrub", async () => {
    const value = "zzSYNTHr1splitValueGamma";
    const t = await app({
      hook: {
        translate: (x) => answerWith(x, { "1.0": `앞 ${value.slice(0, 9)}`, "2.0": `${value.slice(9)} 뒤` }),
      },
    });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const id = m.conversation.id;
    expect(joinedRows(t, id)).toContain(value);
    register(value);
    expect(joinedShown(await shown(t, id))).not.toContain(value);
    await t.app.storedRescrub!.idle();
    expect(joinedRows(t, id)).not.toContain(value);
    expect(joinedRows(t, id)).toContain("[숨김]");
    expect(joinedShown(await shown(t, id))).not.toContain(value);
  });
});

describe("P1: one check right before a send and right before a write", () => {
  const noHaiku = (t: App) =>
    t.app.connections!.store.setPolicy(t.f.users.owner.id, {
      runtime: "claude-code",
      allowed: true,
      models: ["fake-large"],
      efforts: "all",
      allowPersonal: true,
      allowShared: true,
    });

  it("Haiku taken away while the session opens: nothing is sent", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    class Slow extends FakeRuntime {
      override async start(ctx: StartContext) {
        if (ctx.model === MEETING_TRANSLATION_MODEL) await hold;
        return super.start(ctx);
      }
    }
    const rt = new Slow({ runTools: true, models: MODELS });
    const t = await app({ rt });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    noHaiku(t);
    release();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toEqual([]);
    expect(rows(t, m.conversation.id)).toEqual([]);
    // Its session was opened and closed — nothing sent in it.
    await vi.waitFor(() => expect(rt.closed).toBe(rt.opened));
  });

  it("Haiku taken away while the answer is awaited (no event): the answer is not stored", async () => {
    const t = await app({ hook: { translate: (x) => answer(x, [{ gate: "r1-commit" }]) } });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    noHaiku(t);
    releaseGate("r1-commit");
    await t.app.meetings!.translationIdle();
    expect(rows(t, m.conversation.id)).toEqual([]);
  });

  it("the admin takes 회의록 모드's permission back while the answer is awaited: the batch stops at once", async () => {
    const t = await app({ hook: { translate: (x) => answer(x, [{ gate: "r1-skill" }]) } });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await inFlight(t);
    expect(t.app.meetings!.translationRunning()).toBe(1);
    const r = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(r.statusCode, r.body).toBe(200);
    // Stopped by the permission change itself (no tick runs in these tests).
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(0));
    releaseGate("r1-skill");
    await t.app.meetings!.translationIdle();
    expect(rows(t, m.conversation.id)).toEqual([]);
  });
});

describe("P1: a stop decided is the translation's end, before it is written", () => {
  it("the stop's write fails (kept in the ledger): the batch under way is stopped and nothing more is sent or stored", async () => {
    const t = await app({ hook: { translate: (x) => answer(x, [{ gate: "r1-ledger" }]) } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r1_fail_stop BEFORE UPDATE OF status ON meetings WHEN NEW.status = 'stopped' BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r1_fail_stop"));
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    // Still recording in the database (the write failed) — the translation stopped all the same.
    expect(t.app.meetings!.get(id)!.status).toBe("recording");
    expect(t.app.meetings!.translationRunning()).toBe(0);
    releaseGate("r1-ledger");
    await t.app.meetings!.translationIdle();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(rows(t, id)).toEqual([]);
    expect(turns(t)).toHaveLength(1);
  });
});

describe("P2: a value registered after the work ended", () => {
  it("a meeting ended normally is translated again from the masked words; a stopped one is not", async () => {
    const value = "zzSYNTHr1lateValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const t = await app({ texts });
    const done = await create(t, { targetLang: "en" });
    const id = done.conversation.id;
    await feed(t, done, [1, 2]);
    expect((await t.finish(done, 2)).statusCode).toBe(200);
    expect((await t.settle(id))?.status).toBe("done");
    await t.app.meetings!.translationIdle();
    expect(t.app.meetings!.view(id)!.translation?.active).toBe(false);
    const before = turns(t).length;
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBeGreaterThan(before);
    for (const x of turns(t).slice(before)) expect(x.input).not.toContain(value);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.stringContaining("[숨김]") });
    expect(t.app.meetings!.view(id)!.translation?.active).toBe(false);
  });

  it("a stopped meeting's stale translations are removed and not made again", async () => {
    const value = "zzSYNTHr1lateValueStopped";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const t = await app({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    const before = turns(t).length;
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBe(before);
    expect(JSON.stringify(rows(t, id))).not.toContain(value);
    // RB1: stopped (halted for good, no longer recording) — its stale line says 번역 실패, never made again.
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "failed" });
  });
});

describe("P2: `?since=` gives every piece whose shown translations changed", () => {
  it("a registration that makes a later piece's translation stale (its context) raises that piece too", async () => {
    const value = "zzSYNTHr1sinceValue";
    const texts = { ...TEXTS, 101: `${value} ${"가".repeat(140)}` };
    const t = await app({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    const f0 = await t.transcript(id);
    register(value);
    const f1 = await t.transcript(id);
    const since = await t.transcript(id, f0.version);
    const changed = f1.pieces.filter(
      (p) => JSON.stringify(p) !== JSON.stringify(f0.pieces.find((q) => q.seq === p.seq)),
    );
    expect(changed.length).toBeGreaterThan(0);
    for (const p of changed) expect(since.pieces.map((q) => q.seq)).toContain(p.seq);
    // Piece 3's line was translated with 2.x as context: it changed too and is in the answer.
    expect(changed.map((p) => p.seq)).toContain(3);
  });
});

describe("P2: Haiku's usage limit", () => {
  it("a limit in force on the connection: translation cannot be turned on, and says why", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    t.app.connections!.store.recordLimit(
      c.personal,
      `model:${MEETING_TRANSLATION_MODEL}`,
      Date.now() + 3_600_000,
      Date.now() - 1,
    );
    const st = await (await t.api(t.f.cookies.owner, "GET", "/api/meetings")).json();
    expect(st.translation).toEqual({ available: false, reason: "meeting_translation_limited" });
    const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { targetLang: "en" });
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_translation_limited"]);
  });

  it("the runtime answers a limit: recorded on the connection, not a failed try, nothing sent until it passes", async () => {
    let n = 0;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x) => (n++ === 0 ? [{ limit: "한도", resetsAt: Date.now() + 3_600_000 }] : answer(x)),
      },
    });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    expect(turns(t)).toHaveLength(1);
    expect(t.app.connections!.store.limitedUntil(c.personal, MEETING_TRANSLATION_MODEL)).not.toBeNull();
    expect(rows(t, id)).toEqual([]);
    expect((await t.view(id)).translation).toMatchObject({
      available: false,
      reason: "meeting_translation_limited",
    });
    // The limit passes: translated, its lines' tries untouched by the limit.
    t.db.$client.prepare("delete from connection_limits").run();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(rows(t, id).every((r) => r.status === "done" && r.attempts === 1)).toBe(true);
  });

  it("without a connection to record it on: held for this meeting in memory", async () => {
    const t = await app({ hook: { translate: () => [{ limit: "한도", resetsAt: Date.now() + 3_600_000 }] } });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2, 3]);
    expect(turns(t)).toHaveLength(1);
    expect((await t.view(m.conversation.id)).translation).toMatchObject({
      reason: "meeting_translation_limited",
    });
  });
});

describe("P2: an answer whose write failed", () => {
  it("is kept and only its write tried again (after a wait) — no second call; stored once the database takes it", async () => {
    const t = await app({ backoffMs: 1000 });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r1_fail_tr BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r1_fail_tr"));
    await feed(t, m, [1, 2]);
    for (let i = 0; i < 5; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(turns(t)).toHaveLength(1);
    expect(rows(t, id)).toEqual([]);
    t.db.$client.exec("DROP TRIGGER r1_fail_tr");
    t.clock.t += 1500;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(1);
    expect(rows(t, id).map((r) => r.status)).toEqual(["done", "done"]);
  });

  it("a write that never succeeds: the calls stay within the tries' limit", async () => {
    const t = await app();
    const m = await create(t, { targetLang: "en" });
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r1_fail_tr2 BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r1_fail_tr2"));
    await feed(t, m, [1, 2]);
    for (let i = 0; i < 60; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(turns(t).length).toBeLessThanOrEqual(3);
    // The page says 번역 실패 once its tries are used, though none could be recorded.
    expect(await shown(t, m.conversation.id)).toMatchObject({ "1.0": { state: "failed" } });
  });
});

describe("P2: a stopped batch's final usage", () => {
  it("the usage the runtime reports after the interruption is recorded under the batch's id; its text is dropped", async () => {
    class LateUsage extends FakeRuntime {
      override async start(ctx: StartContext) {
        const s = await super.start(ctx);
        if (ctx.model !== MEETING_TRANSLATION_MODEL) return s;
        return {
          ...s,
          turn: (): RuntimeTurn => {
            let wake!: () => void;
            const interrupted = new Promise<void>((r) => (wake = r));
            async function* events() {
              yield { type: "text_delta" as const, text: '{"translations":[' };
              await interrupted;
              yield { type: "usage" as const, inputTokens: 77, outputTokens: 5 };
            }
            return { events: events(), interrupt: async () => wake() };
          },
        };
      }
    }
    const rt = new LateUsage({ runTools: true, models: MODELS });
    const t = await app({ rt });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    await vi.waitFor(() =>
      expect(
        t.db.$client
          .prepare(
            "select purpose, input_tokens, run_id from usage_records where conversation_id = ? and purpose = 'meeting_translation'",
          )
          .all(id),
      ).toEqual([
        {
          purpose: "meeting_translation",
          input_tokens: 77,
          run_id: expect.stringMatching(/^meeting-translation:/),
        },
      ]),
    );
    expect(rows(t, id)).toEqual([]);
  });
});

describe("P3: the 0042 → 0043 upgrade", () => {
  it("a meeting made before 0043 is Korean with translation off and not pinned", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-mig287-"));
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const old = path.join(dir, "drizzle");
    fs.mkdirSync(path.join(old, "meta"), { recursive: true });
    const journal = JSON.parse(
      fs.readFileSync(path.join(MIGRATIONS_DIR, "meta", "_journal.json"), "utf8"),
    ) as {
      entries: { idx: number; tag: string }[];
    };
    const upTo42 = journal.entries.filter((e) => e.idx <= 42);
    expect(upTo42.at(-1)!.tag).toBe("0042_meeting_minutes");
    fs.writeFileSync(
      path.join(old, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: upTo42 }),
    );
    for (const e of upTo42)
      fs.copyFileSync(path.join(MIGRATIONS_DIR, `${e.tag}.sql`), path.join(old, `${e.tag}.sql`));
    const db = openDb(path.join(dir, "db.sqlite"));
    closers.push(() => db.$client.close());
    migrate(db, { migrationsFolder: old });
    const cols = (table: string) =>
      (db.$client.prepare(`pragma table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols("meetings")).not.toContain("source_lang");
    // A user, their meeting conversation and its meeting — as an 0042 server wrote them (required columns only).
    const fill = (table: string, values: Record<string, unknown>) => {
      const info = db.$client.prepare(`pragma table_info(${table})`).all() as {
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
      }[];
      const row: Record<string, unknown> = {};
      for (const c of info)
        if (c.notnull && c.dflt_value === null) row[c.name] = /int/i.test(c.type) ? 1 : `x-${c.name}`;
      Object.assign(row, values);
      const names = Object.keys(row);
      db.$client
        .prepare(`insert into ${table} (${names.join(",")}) values (${names.map(() => "?").join(",")})`)
        .run(...names.map((n) => row[n]));
    };
    fill("users", { id: "u1", email: "old@matrix.test", role: "member" });
    fill("conversations", { id: "c1", owner_id: "u1", kind: "meeting" });
    fill("meetings", { conversation_id: "c1", owner_id: "u1", status: "done" });
    migrate(db, { migrationsFolder: MIGRATIONS_DIR });
    expect(
      db.$client
        .prepare(
          "select source_lang, target_lang, translation_pinned, translation_connection_id from meetings",
        )
        .get(),
    ).toEqual({
      source_lang: "ko",
      target_lang: null,
      translation_pinned: 0,
      translation_connection_id: null,
    });
  });
});
