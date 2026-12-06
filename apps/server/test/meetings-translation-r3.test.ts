import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_MINUTES_PROMPT, MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, releaseGate, typedText, type FakeStep } from "../src/runtime/fake.js";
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
  isTranslation,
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
 * 회의록 모드 실시간 번역 (#287) — PR #289 review round 3, after the replan (RA1–RA9): one destination (the minutes'
 * own decision), the approval is the whole destination (connection and credential), one approval epoch, one persisted
 * halt, the rows a read returns masked as they are returned, tries, one limit, `?since=` and the start screen (web).
 * FakeRuntime and synthetic values only — never a real model.
 */

const translationContexts = (t: { rt: FakeRuntime }) =>
  t.rt.contexts.filter((x) => x.model === MEETING_TRANSLATION_MODEL);
const put = (t: App, id: string, targetLang: string | null) =>
  t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
const halted = (t: App, id: string) => t.app.meetings!.get(id)!.translationHalted;

describe("RA1: one destination — the minutes' own decision", () => {
  it("a meeting without settings follows the defaults as its minutes would: Codex now — nothing goes to Claude", async () => {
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
    expect(translationContexts(t)).toHaveLength(1);
    // The conversation keeps no settings (as one made while nothing could run); the defaults now say Codex.
    t.db.$client
      .prepare("update conversations set runtime = null, model = null, effort = null where id = ?")
      .run(id);
    const d = await t.api(t.f.cookies.owner, "PUT", "/api/settings/defaults", {
      defaults: { runtime: "codex", models: { codex: { model: "fake-codex", effort: null } } },
    });
    expect(d.statusCode, d.body).toBe(200);
    // The minutes' run would go to Codex.
    expect(t.app.runs!.destination({ userId: t.f.users.owner.id, conversationId: id })).toMatchObject({
      runtime: "codex",
    });
    await feed(t, m, [3]);
    expect(translationContexts(t)).toHaveLength(1);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    // Turning it on again asks the same decision: Codex — refused.
    const r = await put(t, id, "en");
    expect([r.statusCode, r.json().error]).toEqual([409, "meeting_translation_runtime"]);
  });
});

describe("RA2: the approval is the whole destination — connection and credential", () => {
  it("the personal key replaced: no line approved on the old key goes with the new one; on again, only new lines", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect(translationContexts(t).map((x) => x.connectionVersion)).toEqual([1]);
    const store = t.app.connections!.store;
    store.update(c.personal, { secret: `sk-ant-TRANSLATEREPLACED${"r".repeat(24)}` });
    store.setTestResult(c.personal, "passed", "ok", 2);
    await feed(t, m, [3]);
    // Nothing went with version 2; halted; 2.1 (approved on version 1) is 번역 실패 for good.
    expect(translationContexts(t).map((x) => x.connectionVersion)).toEqual([1]);
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "failed" });
    // On again: approved on version 2 from the next line; 2.1 and the lines before are never revived.
    expect((await put(t, id, "en")).statusCode).toBe(200);
    expect(halted(t, id)).toBeNull();
    await feed(t, m, [4]);
    const after = translationContexts(t).slice(1);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((x) => x.connectionVersion === 2)).toBe(true);
    const sent = turns(t)
      .slice(1)
      .flatMap((x) => {
        const b = JSON.parse(x.input.trim().split("\n")[1]!) as {
          lines: { id: string }[];
          context: { id: string }[];
        };
        return [...b.lines, ...b.context].map((l) => l.id);
      });
    for (const l of ["1.0", "2.0", "2.1", "3.0", "3.1"]) expect(sent).not.toContain(l);
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "failed" });
  });
});

describe("RA4: a halt is one persisted column", () => {
  it("switched off during its final pass, then 회의록 다시 만들기: still halted — a later registration sends nothing", async () => {
    let release!: () => void;
    const finalBlock = new Promise<void>((r) => (release = r));
    closers.push(() => release());
    const value = "zzSYNTHr3retryValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const t = await app({ texts, script: { finalBlock } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    void t.app.meetings!.idle().catch(() => undefined);
    await vi.waitFor(() => expect(t.app.meetings!.get(id)!.status).toBe("finalizing"));
    t.app.meetings!.setEnabled(false);
    await vi.waitFor(() => expect(t.app.meetings!.get(id)!.status).toBe("failed"));
    expect(halted(t, id)).toBe("meeting_switched_off");
    release();
    t.app.meetings!.setEnabled(true);
    const r = await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/minutes`, { attempt: 0 });
    expect(r.statusCode, r.body).toBe(200);
    expect(t.app.meetings!.get(id)!.status).toBe("finalizing");
    expect(halted(t, id)).toBe("meeting_switched_off");
    const before = turns(t).length;
    register(value);
    await t.app.storedRescrub!.idle();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBe(before);
  });

  it("failed minutes are no halt: a later registration makes the stale lines again", async () => {
    const value = "zzSYNTHr3minutesValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const rt = new FakeRuntime({
      runTools: true,
      models: MODELS,
      // The minutes' run ends without a document (meeting_minutes_missing); translations answer as usual.
      script: (input, memory): FakeStep[] =>
        typedText(input.text).trim() === MEETING_MINUTES_PROMPT
          ? [{ text: "회의록을 만들지 못했어요." }]
          : defaultScript(input, memory),
    });
    const t = await app({ rt, texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    expect((await t.settle(id))?.status).toBe("failed");
    await t.app.meetings!.translationIdle();
    expect(halted(t, id)).toBeNull();
    const before = turns(t).length;
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    expect(turns(t).length).toBeGreaterThan(before);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.stringContaining("[숨김]") });
  });
});

describe("RA5: a read masks the rows it returns", () => {
  it("a stale row between two shown ones (its removal failed): the two shown never join into a known value", async () => {
    const value = "zzSYNTHr3readValue";
    const inB = "zzSYNTHr3middleSource";
    const texts = { ...TEXTS, 101: `${inB} ${"가".repeat(140)}` };
    const t = await app({
      texts,
      // One line per batch, no context: only 2.0's own translation reads its source.
      limits: { lines: 1, context: 0 },
      hook: {
        translate: (x) =>
          answerWith(x, { "1.0": `앞 ${value.slice(0, 9)}`, "2.0": "가운데", "2.1": `${value.slice(9)} 뒤` }),
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r3_fail_del BEFORE DELETE ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r3_fail_del"));
    register(inB);
    register(value);
    // The stale row (2.0) is still stored; what the read returns never holds the value, joined in order.
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}`)).toContain("2.0");
    const sh = await shown(t, id);
    // Its stale row is not shown (the stopped meeting's line says 번역 실패 — RB1).
    expect(sh["2.0"]).toEqual({ lang: "en", state: "failed" });
    expect(joinedShown(sh)).not.toContain(value);
    expect(joinedShown(sh)).toContain("[숨김]");
  });
});

describe("RA3: one approval epoch", () => {
  it("the meeting's connection changed and changed back while the answer was awaited: that answer is not stored", async () => {
    let n = 0;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x) =>
          ++n === 1 ? [{ gate: "r3-aba" }, ...answerWith(x, { "1.0": "[first]" })] : answer(x),
      },
    });
    connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    const settings = (useShared: boolean) =>
      t.api(t.f.cookies.owner, "PUT", `/api/conversations/${id}/settings`, { useShared });
    expect((await settings(true)).statusCode).toBe(200);
    expect((await settings(false)).statusCode).toBe(200);
    releaseGate("r3-aba");
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    // The change to the shared connection halted it at once (RA2) — back again, it stays halted until turned on;
    // the answer begun before the changes is never stored.
    expect(halted(t, id)).toBe("meeting_translation_connection");
    expect(rows(t, id)).toEqual([]);
    expect(turns(t)).toHaveLength(1);
  });

  it("a change that leaves the destination as it was still drops the batch begun before it; a new batch translates", async () => {
    let n = 0;
    const t = await app({
      hook: {
        translate: (x) =>
          ++n === 1 ? [{ gate: "r3-epoch" }, ...answerWith(x, { "1.0": "[first]" })] : answer(x),
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    // The admin saves the same runtime policy again (the destination unchanged): the epoch goes up all the same.
    const p = await t.api(
      t.f.cookies.admin,
      "PUT",
      `/api/admin/users/${t.f.users.owner.id}/runtime-policies`,
      {
        items: [
          {
            runtime: "claude-code",
            allowed: true,
            models: "all",
            efforts: "all",
            allowPersonal: true,
            allowShared: true,
          },
        ],
      },
    );
    expect(p.statusCode, p.body).toBe(200);
    expect(t.app.meetings!.translationRunning()).toBe(0);
    releaseGate("r3-epoch");
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(JSON.stringify(rows(t, id))).not.toContain("[first]");
    expect(rows(t, id).map((r) => r.status)).toEqual(["done", "done"]);
    expect(turns(t)).toHaveLength(2);
    expect(halted(t, id)).toBeNull();
  });

  it("a kept answer (its write failed) is dropped when a permission is taken back and given back", async () => {
    let n = 0;
    const t = await app({
      backoffMs: 1000,
      hook: {
        translate: (x) => (++n === 1 ? answerWith(x, { "1.0": "[first]", "2.0": "[first]" }) : answer(x)),
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r3_fail_tr BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r3_fail_tr"));
    await feed(t, m, [1, 2]);
    expect(t.app.meetings!.translationTracked().unsaved).toBe(1);
    const url = `/api/admin/users/${t.f.users.owner.id}/skills/audio-transcription`;
    expect((await t.api(t.f.cookies.admin, "PUT", url, { enabled: false })).statusCode).toBe(200);
    expect(t.app.meetings!.translationTracked().unsaved).toBe(0);
    expect((await t.api(t.f.cookies.admin, "PUT", url, { enabled: true })).statusCode).toBe(200);
    t.db.$client.exec("DROP TRIGGER r3_fail_tr");
    t.clock.t += 5000;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(JSON.stringify(rows(t, id))).not.toContain("[first]");
  });
});

describe("RA6: a batch dropped because its input changed counts no try for any line", () => {
  it("three registrations in its later line: its first line is never 번역 실패", async () => {
    const values = ["zzSYNTHr3laterOne", "zzSYNTHr3laterTwo", "zzSYNTHr3laterThree"];
    const texts = { ...TEXTS, 101: `${values.join(" ")} ${"가".repeat(140)}` };
    let n = 0;
    const t = await app({
      texts,
      hook: { translate: (x) => (++n <= 3 ? answer(x, [{ gate: `r3-later-${n}` }]) : answer(x)) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    for (let i = 1; i <= 3; i++) {
      await inFlight(t, i);
      expect(body(turns(t).at(-1)!.input).lines.map((l) => l.id)).toEqual(["1.0", "2.0"]);
      register(values[i - 1]!);
      releaseGate(`r3-later-${i}`);
      await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(0));
      t.app.meetings!.wake();
    }
    await t.app.meetings!.translationIdle();
    const sh = await shown(t, id);
    expect(sh["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
    expect(sh["2.0"]).toMatchObject({ lang: "en", text: expect.stringContaining("[숨김]") });
  });
});

describe("RA7: one limit — computed once, shared by memory, the record, turning on and every batch", () => {
  it("its record failing: turning on is refused as limited; the record written later carries the very end computed first", async () => {
    let first = true;
    const t = await app({
      needsConnection: true,
      hook: {
        translate: (x): FakeStep[] => {
          if (!first) return answer(x);
          first = false;
          return [{ limit: "한도", retryAfterMs: 600_000 }];
        },
      },
    });
    const c = connect(t);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER r3_fail_limit BEFORE INSERT ON connection_limits BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS r3_fail_limit"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    const at = t.clock.t;
    await feed(t, m, [1, 2]);
    expect(turns(t)).toHaveLength(1);
    // The start screen and turning on read the same limit (held in memory).
    const st = (
      await t.api(t.f.cookies.owner, "GET", "/api/meetings?runtime=claude-code&model=fake-large&useShared=0")
    ).json();
    expect(st.translation).toEqual({ available: false, reason: "meeting_translation_limited" });
    expect((await put(t, id, null)).statusCode).toBe(200);
    const on = await put(t, id, "en");
    expect([on.statusCode, on.json().error]).toEqual([409, "meeting_translation_limited"]);
    // Written later (the clock moved on): its end is the one computed when the limit came.
    t.db.$client.exec("DROP TRIGGER r3_fail_limit");
    t.clock.t += 5000;
    t.app.meetings!.wake();
    const rec = t.db.$client
      .prepare("select scope, until from connection_limits where connection_id = ?")
      .all(c.personal);
    expect(rec).toEqual([{ scope: `model:${MEETING_TRANSLATION_MODEL}`, until: at + 600_000 }]);
  });
});

describe("RA8: `?since=` follows approvals and halts", () => {
  it("a held line turned 번역 실패 by a new approval, and a halt's lost 번역 중: their pieces come with `?since=`", async () => {
    const t = await app({ needsConnection: true });
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const changed = async (f0: Awaited<ReturnType<App["transcript"]>>) => {
      const f1 = await t.transcript(id);
      const since = await t.transcript(id, f0.version);
      const diff = f1.pieces.filter(
        (p) => JSON.stringify(p) !== JSON.stringify(f0.pieces.find((q) => q.seq === p.seq)),
      );
      expect(diff.length).toBeGreaterThan(0);
      for (const p of diff) expect(since.pieces.map((q) => q.seq)).toContain(p.seq);
    };
    // Halted (the connection gone): 2.1's 번역 중 becomes 번역 실패.
    const f0 = await t.transcript(id);
    t.app.connections!.store.disconnect(c.personal);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(halted(t, id)).toBe("meeting_translation_connection");
    await changed(f0);
    // On again (approved on the shared connection): the halt's state goes.
    const f1 = await t.transcript(id);
    expect((await put(t, id, "en")).statusCode).toBe(200);
    expect(halted(t, id)).toBeNull();
    const after = await t.transcript(id);
    const since = await t.transcript(id, f1.version);
    expect(after.version).toBeGreaterThan(f1.version);
    expect(since.pieces.length).toBeGreaterThan(0);
  });
});

void isTranslation;
