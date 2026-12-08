import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import type { StartContext } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { cleanWindow } from "../src/meetings/translate.js";
import { closers, start } from "./helpers/meeting-app.js";
import {
  answer,
  answerWith,
  app,
  connect,
  create,
  feed,
  isTranslation,
  MODELS,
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
 * #300 (B, 0): held lines translated at their piece's commit — only those wholly before the safe end (no registered
 * value can begin in them with the words to come: `knownSafeEnd`, the stream scanner's own short-prefix rule), never
 * in one batch with confirmed lines; their answer kept in memory and shown, stored by the usual write once confirmed
 * (the same batch fingerprint and approval — Haiku never asked again), dropped otherwise. What is sent is read again
 * after the session opened. FakeRuntime and a scripted runner only; synthetic values only.
 */

const body = (input: string) =>
  JSON.parse(input.trim().split("\n")[1]!) as {
    source: string;
    target: string;
    context: { id: string; text: string }[];
    lines: { id: string; text: string }[];
  };
/** The ids every batch sent as lines to translate (in order). */
const sentLines = (t: { rt: FakeRuntime }) => turns(t).flatMap((x) => body(x.input).lines.map((l) => l.id));

/** A runtime whose Haiku sessions wait at `hold` before they open (the window between a batch's start and its send). */
function slow(hold: { wait?: Promise<void> }) {
  class Slow extends FakeRuntime {
    override async start(ctx: StartContext) {
      if (ctx.model === MEETING_TRANSLATION_MODEL && hold.wait) await hold.wait;
      return super.start(ctx);
    }
  }
  return new Slow({ runTools: true, models: MODELS });
}

const early = (o: Parameters<typeof app>[0] = {}) => app({ ...o, early: true });

describe("#300 (0): what is sent ends before the safe end", () => {
  // The words end in Korean (no random key the test server registers begins with one): what decides is the value.
  it("a held line ending in a short prefix of a registered value (4 characters) is never sent early; sent masked once the value is whole", async () => {
    const value = "비밀접두ZPLM9KD42";
    register(value);
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(140)} 결제키 비밀접두`,
      101: `ZPLM9KD42 다음 ${"나".repeat(140)}`,
    };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    // Its end may still become the value: nothing sent; shown 번역 중 (its words shown as the stream shows them).
    expect(turns(t)).toEqual([]);
    expect(await shown(t, id)).toEqual({ "1.0": { lang: "en", state: "pending" } });
    await feed(t, m, [2]);
    // The value whole across the two lines: masked where it begins, and only then sent.
    const all = turns(t)
      .map((x) => x.input)
      .join("\n");
    expect(all).not.toContain("비밀접두");
    expect(all).not.toContain("ZPLM9");
    expect(turns(t).length).toBeGreaterThan(0);
    const first = turns(t).find((x) => body(x.input).lines.some((l) => l.id === "1.0"))!;
    expect(body(first.input).lines.find((l) => l.id === "1.0")!.text).toContain("결제키 [숨김]");
    expect(JSON.stringify(rows(t, id))).not.toContain("비밀접두");
  });

  it("the same line without the registration: sent at its piece's commit", async () => {
    const texts = { ...TEXTS, 100: `${"가".repeat(140)} 결제키 비밀접두` };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1]);
    expect(sentLines(t)).toEqual(["1.0"]);
    expect(body(turns(t)[0]!.input).lines[0]!.text).toBe(texts[100]);
  });

  it("a value registered while the early batch's session opens, its prefix now at the line's end: nothing is sent (read again after the session opened)", async () => {
    const texts = { ...TEXTS, 100: `${"가".repeat(140)} 결제키 확인코드` };
    const hold: { wait?: Promise<void> } = {};
    let release!: () => void;
    hold.wait = new Promise<void>((r) => (release = r));
    const rt = slow(hold);
    const t = await early({ rt, texts });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1]);
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    // The words read the same masked (3 characters are never masked) — but may now become the value.
    register("확인코드QX8ZPLM9");
    hold.wait = undefined;
    release();
    await t.app.meetings!.translationIdle();
    // What went out: nothing (its session opened and closed, no turn in it).
    expect(turns(t)).toEqual([]);
    await vi.waitFor(() => expect(rt.closed).toBe(rt.opened));
    // The next read: still held, still 번역 중.
    expect(await shown(t, m.conversation.id)).toEqual({ "1.0": { lang: "en", state: "pending" } });
  });

  it("a value registered while the early batch's session opens, inside the line: nothing plain is sent; the next read is masked", async () => {
    const value = "zzSYNTH300heldValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const hold: { wait?: Promise<void> } = {};
    let release!: () => void;
    hold.wait = new Promise<void>((r) => (release = r));
    const rt = slow(hold);
    const t = await early({ rt, texts });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1]);
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    register(value);
    hold.wait = undefined;
    release();
    await t.app.meetings!.translationIdle();
    await t.app.storedRescrub!.idle();
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    for (const x of turns(t)) expect(x.input).not.toContain(value);
    const sh = await shown(t, m.conversation.id);
    expect(JSON.stringify(sh)).not.toContain(value);
  });

  it("the permission taken back while the early batch's session opens: nothing is sent", async () => {
    const hold: { wait?: Promise<void> } = {};
    let release!: () => void;
    hold.wait = new Promise<void>((r) => (release = r));
    const rt = slow(hold);
    const t = await early({ rt });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1]);
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    const r = await t.api(t.f.cookies.admin, "PUT", `/api/admin/users/${t.f.users.owner.id}/skills`, {
      skills: ["python-scratchpad"],
    });
    expect(r.statusCode, r.body).toBe(200);
    hold.wait = undefined;
    release();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toEqual([]);
    expect(rows(t, m.conversation.id)).toEqual([]);
  });
});

describe("#300 (B2): the early answer — shown at once, stored once confirmed", () => {
  it("each line is sent once: its early answer is stored when its piece's words are confirmed (no second call)", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    const ids = sentLines(t);
    expect(new Set(ids).size).toBe(ids.length);
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}:${r.attempts}`)).toEqual([
      "1.0:done:1",
      "2.0:done:1",
      "2.1:done:1",
      "3.0:done:1",
    ]);
    expect((await shown(t, id))["3.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[300]}` });
    expect(t.rt.closed).toBe(t.rt.opened);
    // The usage: each early batch its own row too.
    const usage = t.db.$client
      .prepare("select count(*) as n from usage_records where purpose = 'meeting_translation'")
      .get() as { n: number };
    expect(usage.n).toBe(turns(t).length);
  });

  it("a value registered after the early answer came, inside its line: hidden at once, dropped; the line is sent again masked once confirmed", async () => {
    const value = "zzSYNTH300keptValue";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect(await shown(t, id)).toEqual({ "1.0": { lang: "en", text: `[en] ${texts[100]}` } });
    register(value);
    // The very next read: its source reads differently — the kept answer is not shown.
    const now = await shown(t, id);
    expect(JSON.stringify(now)).not.toContain(value);
    expect(now["1.0"]).toEqual({ lang: "en", state: "pending" });
    await t.app.storedRescrub!.idle();
    await feed(t, m, [2]);
    const again = turns(t).slice(1);
    expect(again.some((x) => body(x.input).lines.some((l) => l.id === "1.0"))).toBe(true);
    for (const x of again) expect(x.input).not.toContain(value);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: expect.stringContaining("[숨김]") });
    expect(JSON.stringify(rows(t, id))).not.toContain(value);
  });

  it("an early answer whose line read differently once confirmed is dropped and the line sent again (the fingerprint)", async () => {
    // Registered after the early answer came: three characters of it end the held line — not masked while held (a
    // cut-off value is masked from 8 characters on), so the line reads the same until its next piece makes it whole.
    const value = "끝말접두SPLITHELD";
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(140)} 문장 끝말접두`,
      101: `SPLITHELD ${"나".repeat(140)}`,
    };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect(sentLines(t)).toEqual(["1.0"]);
    // Registered after its early answer: a prefix now ends the line (its words read the same). PR #302 r1: from the very
    // next read the kept answer is not shown (its line may no longer be sent) — GET and the live stream both.
    register(value);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "pending" });
    const snap = t.app.meetings!.snapshot(id, { provisional: true })!;
    const seg = snap.transcript.pieces.find((p) => p.seq === 1)!.segments[0]!;
    expect(seg.translation).toEqual({ lang: "en", state: "pending" });
    await feed(t, m, [2]);
    // Confirmed, the line reads `문장 [숨김]`: the kept answer (of `… 끝말접두`) is never stored; the line goes again.
    const sent = turns(t).slice(1);
    const again = sent.find((x) => body(x.input).lines.some((l) => l.id === "1.0"))!;
    expect(body(again.input).lines.find((l) => l.id === "1.0")!.text).toContain("문장 [숨김]");
    const r = rows(t, id).find((x) => x.seq === 1 && x.line_index === 0)!;
    expect(r.text).toContain("[숨김]");
    expect(r.text).not.toContain("끝말접두");
  });
});

describe("#300 (B3): the end, a stop, off, a deletion, a restart, a failed write", () => {
  it("a stop while an early answer is kept: never stored; its line says 번역 실패", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: `[en] ${TEXTS[100]}` });
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    await t.idle();
    await t.app.meetings!.translationIdle();
    expect(rows(t, id)).toEqual([]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "failed" });
    expect(t.app.meetings!.translationTracked()).toMatchObject({ jobs: 0, unsaved: 0 });
  });

  it("turned off while an early answer is kept: never stored (every approval revoked); nothing more sent", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    const off = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: null,
    });
    expect(off.statusCode).toBe(200);
    await feed(t, m, [2]);
    expect(rows(t, id)).toEqual([]);
    expect(sentLines(t)).toEqual(["1.0"]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "failed" });
  });

  it("deleted while an early batch is under way: stopped, nothing stored or kept", async () => {
    const t = await early({ hook: { translate: (x) => answer(x, [{ gate: "e300-del" }]) } });
    closers.push(async () => releaseGate("e300-del"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1]);
    await vi.waitFor(() => expect(turns(t)).toHaveLength(1));
    await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
    releaseGate("e300-del");
    await t.app.meetings!.translationIdle();
    expect(rows(t, id)).toEqual([]);
    expect(turns(t)).toHaveLength(1);
    expect(t.app.meetings!.translationTracked()).toEqual({ active: 0, gens: 0, jobs: 0, unsaved: 0 });
  });

  it("the normal end: the last held lines' early answers are stored (no second call) once the end confirms them", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    const before = sentLines(t);
    expect(before).toContain("2.1");
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    await t.app.meetings!.translationIdle();
    const ids = sentLines(t);
    expect(ids.filter((l) => l === "2.1")).toEqual(["2.1"]);
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}`)).toEqual([
      "1.0:done",
      "2.0:done",
      "2.1:done",
      "2.2:done",
    ]);
    expect(t.app.meetings!.view(id)!.translation).toMatchObject({ active: false });
  });

  it("a restart while an early answer is kept: it is gone with the held words — never stored, never sent again", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: `[en] ${TEXTS[100]}` });
    await t.app.close();
    closers.pop();
    const rt2 = runtime({});
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: rt2,
      script: { texts: TEXTS },
      translation: { backoffMs: 0 },
    });
    await later.idle();
    await later.app.meetings!.translationIdle();
    expect(later.app.meetings!.get(id)!.status).toBe("stopped");
    // #287 RC1 (확정 사항 2, as corrected): its translation halted by the restart.
    expect(later.app.meetings!.get(id)!.translationHalted).toBe("meeting_interrupted");
    expect(
      t.db.$client.prepare("select count(*) as n from meeting_translations where meeting_id = ?").get(id),
    ).toEqual({ n: 0 });
    expect(rt2.turnLog.filter((x) => isTranslation(x.input))).toEqual([]);
  });

  it("the early answer's write fails once confirmed: kept, its write tried again — never a second call", async () => {
    const t = await early({ backoffMs: 1 });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER e300_fail_insert BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS e300_fail_insert"));
    await upload(t, m, [2]);
    await t.app.meetings!.translationIdle();
    expect(rows(t, id)).toEqual([]);
    t.db.$client.exec("DROP TRIGGER e300_fail_insert");
    for (let i = 0; i < 5 && !rows(t, id).some((r) => r.seq === 1); i++) {
      t.clock.t += 60_000;
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(rows(t, id).find((r) => r.seq === 1)).toMatchObject({ status: "done", attempts: 1 });
    expect(sentLines(t).filter((l) => l === "1.0")).toEqual(["1.0"]);
  });
});

describe("#300 (B1): approvals", () => {
  it("a held line of a revoked approval is never sent early (off, then on again)", async () => {
    const t = await early({ hook: { translate: (x) => answer(x, [{ gate: "e300-rev" }]) } });
    closers.push(async () => releaseGate("e300-rev"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1]);
    await vi.waitFor(() => expect(turns(t)).toHaveLength(1));
    // Off while its early batch is under way, then on again (a new boundary from the next line).
    expect(
      (await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang: null }))
        .statusCode,
    ).toBe(200);
    expect(
      (await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang: "en" }))
        .statusCode,
    ).toBe(200);
    releaseGate("e300-rev");
    await t.app.meetings!.translationIdle();
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "failed" });
    expect(sentLines(t)).toEqual(["1.0"]);
    expect(rows(t, id)).toEqual([]);
  });
});

describe("PR #302 r1", () => {
  it('P1: escaping makes a short prefix of a value (a quote written `\\"`): the held line is not sent early; without the value it is', async () => {
    // A value with a backslash before a quote: it exists only as the turn's JSON writes the words.
    const value = 'zq\\"Ku300SECRETX';
    const texts = { ...TEXTS, 100: `${"가".repeat(140)} 끝 zq"` };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    register(value);
    await feed(t, m, [1]);
    expect(turns(t)).toEqual([]);
    expect(await shown(t, m.conversation.id)).toEqual({ "1.0": { lang: "en", state: "pending" } });
    const plain = await early({ texts });
    const m2 = await create(plain, { targetLang: "en" });
    knownSecrets.remove(value);
    await feed(plain, m2, [1]);
    expect(sentLines(plain)).toEqual(["1.0"]);
  });

  it("RP1: a line whose translation completes a value with its words: the next held line beside it is never sent early — the confirmed path takes it", async () => {
    register("끝값AB300XYZ");
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(140)} 끝값AB`,
      101: `둘째 ${"나".repeat(140)}`,
      200: `셋째 ${"다".repeat(140)}`,
    };
    const t = await early({
      texts,
      // The confirmed batch first, the early one after it (one place): 1.0 is translated by then.
      limits: { concurrent: 1 },
      hook: { translate: (x) => answerWith(x, { "1.0": "300XYZ 번역" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // The page shows 1.0's end masked with its translation's start; 2.1's window holds them — not clean: not sent early.
    expect(JSON.stringify(await t.transcript(id))).not.toContain("300XYZ");
    expect(sentLines(t)).not.toContain("2.1");
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    // Confirmed: the usual path sends it (its own masking — the confirmed path as it is).
    await feed(t, m, [3]);
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1"]);
  });
  it("RP1 (r4): two one-line answers holding one value between them: the dirty front drops both — neither shown, both confirmed together (masked)", async () => {
    const value = "zzSPLITearly300";
    register(value);
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(150)}`,
      101: `둘째 짧은 줄${"나".repeat(12)}`,
      200: `셋째 짧은 줄${"다".repeat(12)}`,
    };
    const t = await early({
      texts,
      hook: { translate: (x) => answerWith(x, { "2.0": "앞 zzSPLITe", "2.1": "arly300 뒤" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // The front answer ends in the value's start: dropped, and every held line beside it handed to the confirmed path.
    expect(sentLines(t)).not.toContain("2.1");
    for (const read of [
      JSON.stringify(await t.transcript(id)),
      JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true })),
    ]) {
      expect(read).not.toContain("zzSPLIT");
      expect(read).not.toContain("arly300");
    }
    const sh = await shown(t, id);
    expect(sh["2.0"]).toEqual({ lang: "en", state: "pending" });
    expect(sh["2.1"]).toEqual({ lang: "en", state: "pending" });
    // Confirmed: one batch with both — #287 masks the two answers as one text.
    await feed(t, m, [3]);
    const both = turns(t).findLast((x) => body(x.input).lines.some((l) => l.id === "2.0"))!;
    expect(body(both.input).lines.map((l) => l.id)).toEqual(expect.arrayContaining(["2.0", "2.1"]));
    const stored = JSON.stringify(rows(t, id));
    expect(stored).not.toContain("zzSPLIT");
    expect(stored).not.toContain("arly300");
    expect(JSON.stringify(await t.transcript(id))).not.toContain("arly300");
  });
  it("RP1: a late early answer next to a stored line whose translation it would complete a value with: dropped, never shown or stored", async () => {
    register("TRENDXYZ12");
    const texts = { ...TEXTS, 100: "가".repeat(150), 101: "나나 짧은 말.", 200: "다".repeat(150) };
    const t = await early({
      texts,
      limits: { concurrent: 1 },
      hook: { translate: (x) => answerWith(x, { "2.0": "번역 TREND", "2.1": "XYZ12 번역" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // 2.0 stored by the confirmed path; 2.1's early answer would make the value with it: dropped.
    expect(rows(t, id).find((r) => r.seq === 2 && r.line_index === 0)).toMatchObject({ status: "done" });
    expect(sentLines(t)).toContain("2.1");
    const sh = await shown(t, id);
    expect(sh["2.1"]).toEqual({ lang: "en", state: "pending" });
    expect(JSON.stringify(sh)).not.toContain("XYZ12");
    expect(rows(t, id).find((r) => r.seq === 2 && r.line_index === 1)).toBeUndefined();
  });
  it("RP1: a value escaping makes over two held lines (whole only in JSON form): neither line is sent early", async () => {
    const value = 'zq\\"Ku300SECRET';
    register(value);
    const texts = {
      ...TEXTS,
      100: "가".repeat(150),
      101: '나나 짧은 줄 zq"',
      200: "Ku300SECRET 다음 다다다.",
    };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    expect(sentLines(t)).not.toContain("2.0");
    expect(sentLines(t)).not.toContain("2.1");
    for (const x of turns(t)) {
      expect(x.input).not.toContain("Ku300");
      expect(x.input).not.toContain("zq");
    }
  });
  it("RP1: an early answer whose line now ends in a value's prefix (registered after): dropped at once, the line goes the confirmed way", async () => {
    const value = "끝말접두SPLITHELD";
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(120)} 끝말접두`,
      101: "나나나 짧은 말.",
      200: "다다 짧은 말.",
    };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect(sentLines(t)).toEqual(["1.0"]);
    register(value);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "pending" });
    // Never sent early again (its field ends in the value's start); confirmed, the usual path sends it.
    await feed(t, m, [2, 3]);
    expect(sentLines(t).filter((l) => l === "1.0")).toEqual(["1.0", "1.0"]);
    expect(rows(t, id).find((r) => r.seq === 1)).toMatchObject({ status: "done" });
  });
  it("P2 (r2): a usage limit while a confirmed batch is under way stops that call only — a kept answer stays shown", async () => {
    let gated = true;
    const t = await early({
      needsConnection: true,
      hook: {
        translate: (x) =>
          gated && body(x).lines.some((l) => l.id === "2.0") ? answer(x, [{ gate: "e300-rf2" }]) : undefined,
      },
    });
    closers.push(async () => releaseGate("e300-rf2"));
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    // 2.1's early answer kept — in order (PR #302 r5): not shown while 2.0's answer is under way.
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    const store = t.app.connections!.store;
    store.recordLimit(c.personal, `model:${MEETING_TRANSLATION_MODEL}`, t.clock.t + 60_000, t.clock.t);
    t.app.meetings!.wake();
    expect(t.app.meetings!.translationRunning()).toBe(0);
    gated = false;
    releaseGate("e300-rf2");
    t.clock.t += 120_000;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    const sh = await shown(t, id);
    expect(sh["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    expect(sh["2.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[101]}` });
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1"]);
  });

  it("P2 (r2): a kept answer whose write failed is stored right before translation is turned off (the database back)", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER e300_fail_off BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS e300_fail_off"));
    await upload(t, m, [2]);
    await t.app.meetings!.translationIdle();
    expect(rows(t, id).find((r) => r.seq === 1)).toBeUndefined();
    t.db.$client.exec("DROP TRIGGER e300_fail_off");
    const off = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: null,
    });
    expect(off.statusCode).toBe(200);
    expect(rows(t, id).find((r) => r.seq === 1)).toMatchObject({ status: "done", attempts: 1 });
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
  });

  it("P2 (r2): kept answers whose writes fail each wait their own backoff (no write tried again on every pass)", async () => {
    const texts = { ...TEXTS, 100: "가".repeat(150), 101: "나".repeat(20), 200: "다".repeat(20) };
    const t = await early({ texts, backoffMs: 1000 });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    t.db.$client.exec(
      "CREATE TEMP TRIGGER e300_fail_many BEFORE INSERT ON meeting_translations BEGIN SELECT RAISE(ABORT,'injected'); END",
    );
    closers.push(() => t.db.$client.exec("DROP TRIGGER IF EXISTS e300_fail_many"));
    // Piece 3 confirms 1.0, 2.0 and 2.1 at once: three kept answers to store, every write failing.
    await upload(t, m, [3]);
    await t.app.meetings!.translationIdle();
    const failures = () =>
      t.log
        .join("")
        .split("\n")
        .filter((l) => l.includes('"meeting.translation_failed"') && l.includes('"count"')).length;
    const first = failures();
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 4; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(failures()).toBe(first);
  });

  it("P2 (r2): a runtime that could not start leaves no wait for a new approval (off, then on again)", async () => {
    let broken = true;
    let starts = 0;
    class Flaky extends FakeRuntime {
      override async start(ctx: StartContext) {
        if (ctx.model === MEETING_TRANSLATION_MODEL) {
          starts++;
          if (broken) throw new Error("start failed");
        }
        return super.start(ctx);
      }
    }
    const rt = new Flaky({ runTools: true, models: MODELS });
    const t = await early({ rt, backoffMs: 60_000 });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect(starts).toBe(1);
    broken = false;
    const put = (targetLang: string | null) =>
      t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
    expect((await put(null)).statusCode).toBe(200);
    expect((await put("en")).statusCode).toBe(200);
    expect(t.app.meetings!.translationTracked()).toMatchObject({ jobs: 0 });
    // Piece 2's held line (of the new approval) goes at once — no wait inherited.
    await feed(t, m, [2]);
    expect(starts).toBeGreaterThan(1);
    expect(sentLines(t)).toContain("2.1");
  });

  it("P2: a line confirmed while the next is still held keeps its translation when translation is turned off; the held one says 번역 실패", async () => {
    const texts = {
      ...TEXTS,
      100: "가".repeat(150),
      101: "나".repeat(20),
      200: "다".repeat(60),
      201: "라".repeat(50),
      300: "마".repeat(50),
    };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    const tr = await t.transcript(id);
    expect(tr.liveTail.map((l) => `${l.seq}.${l.index}`)).not.toContain("2.0");
    expect(tr.liveTail.map((l) => `${l.seq}.${l.index}`)).toContain("2.1");
    const off = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: null,
    });
    expect(off.statusCode).toBe(200);
    const sh = await shown(t, id);
    expect(sh["2.0"]).toEqual({ lang: "en", text: `[en] ${texts[101]}` });
    expect(sh["2.1"]).toEqual({ lang: "en", state: "failed" });
  });

  it("P2: a registration that changes one batch's input stops that batch only — another's kept answer stays shown", async () => {
    const value = "zzSYNTHjob300";
    const texts = { ...TEXTS, 100: `${value} ${"가".repeat(140)}` };
    let gated = true;
    const t = await early({
      texts,
      limits: { context: 0 },
      hook: {
        translate: (x) => {
          const ids = body(x).lines.map((l) => l.id);
          // 1.0's early batch answers nothing (it stays untranslated until confirmed).
          if (ids.join() === "1.0") return [{ text: JSON.stringify({ translations: [] }) }];
          return gated && ids.includes("2.0") ? answer(x, [{ gate: "e300-one" }]) : undefined;
        },
      },
    });
    closers.push(async () => releaseGate("e300-one"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    // 1.0 and 2.0's confirmed batch held at its gate; 2.1's early answer kept (the value is not in its window).
    // 2.1's early answer kept — in order (PR #302 r5): not shown while 2.0's answer is under way.
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    register(value);
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    gated = false;
    releaseGate("e300-one");
    await t.app.meetings!.translationIdle();
    // Kept through the registration (never asked again), shown once the lines before it have theirs.
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1"]);
    for (const x of turns(t).slice(-1)) expect(x.input).not.toContain(value);
  });
  it("P2: a usage limit before the first early answer: once it passes, the held line is sent (never left idle)", async () => {
    let n = 0;
    const t = await early({
      hook: { translate: (x) => (n++ === 0 ? [{ limit: "한도", retryAfterMs: 30_000 }] : answer(x)) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect(turns(t)).toHaveLength(1);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "pending" });
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(1);
    // The limit passes (the meeting still recording).
    t.clock.t += 60_000;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(turns(t)).toHaveLength(2);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
  });

  it("P2: an early answer without its line spends no try — the line is sent once confirmed (one try allowed)", async () => {
    let n = 0;
    const t = await early({
      limits: { attempts: 1 },
      hook: { translate: (x) => (n++ === 0 ? [{ text: JSON.stringify({ translations: [] }) }] : answer(x)) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "pending" });
    await feed(t, m, [2]);
    expect(rows(t, id).find((r) => r.seq === 1)).toMatchObject({ status: "done", attempts: 1 });
    expect(sentLines(t).filter((l) => l === "1.0")).toEqual(["1.0", "1.0"]);
  });

  it("RP1: a value across two fields (it begins at the end of one): the line is never sent early — no session opened for it", async () => {
    const across = 'alpha"}],"lines":[{"id":"2.0","text":"omega';
    register(across);
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(150)} alpha`,
      101: "omega 짧은 줄.",
      200: "끝 문장이에요.",
    };
    const t = await early({ texts });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const opened = () => t.rt.contexts.filter((c) => c.model === MEETING_TRANSLATION_MODEL).length;
    expect(opened()).toBe(turns(t).length);
    expect(sentLines(t)).not.toContain("1.0");
    expect(sentLines(t)).not.toContain("2.0");
    for (const x of turns(t)) expect(x.input).not.toContain("alpha");
  });
  it("P2: the runtime failing to start an early batch: the next one waits a backoff (no session opened on every pass)", async () => {
    let starts = 0;
    class Broken extends FakeRuntime {
      override async start(ctx: StartContext) {
        if (ctx.model === MEETING_TRANSLATION_MODEL) {
          starts++;
          throw new Error("start failed");
        }
        return super.start(ctx);
      }
    }
    const rt = new Broken({ runTools: true, models: MODELS });
    const t = await early({ rt, backoffMs: 1000 });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1]);
    expect(starts).toBe(1);
    for (let i = 0; i < 3; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(starts).toBe(1);
    t.clock.t += 5_000;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(starts).toBe(2);
    expect(t.log.join("")).toContain('"meetingLive":"held"');
  });
});

describe("RP1: the clean window", () => {
  const clean = (windows: string[][], fields: string[] = []) => cleanWindow(windows, fields, knownSecrets);

  it("no known value whole: clean; whole raw, across two slots, as the JSON writes them, or a masked word: not", () => {
    register("ZZFULL3000");
    expect(clean([["가나다 ", "라마."]], ["라마."])).toBe(true);
    expect(clean([["앞 ZZFULL3000 뒤"]])).toBe(false);
    // Across two slots side by side on the page (a line's words and a translation).
    expect(clean([["번역 ZZFU", "LL3000 다음"]])).toBe(false);
    expect(clean([["[숨김] 뒤"]])).toBe(false);
    // Whole only once each slot is escaped as the stream and the turn write it.
    register('qq\\"Q3sl0t');
    expect(clean([['번역 qq"', "Q3sl0t 다음"]])).toBe(false);
  });

  it("a field: no value whole or begun (a prefix of any length at its end) — raw and serialized", () => {
    register("ZZFULL3001");
    expect(clean([["앞 Z"]], ["앞 Z"])).toBe(false);
    register('q\\"Q30000x');
    // Whole only as escaped: the window (as written out) already holds it.
    expect(clean([['값 q"Q30000x 끝']])).toBe(false);
    expect(clean([["값 끝"]], ['값 q"Q30000x 끝'])).toBe(false);
    expect(clean([['값 q"']], ['값 q"'])).toBe(false);
  });

  it("P1 (r5, r7): the window's end — a prefix of any length: not clean (raw and as escaped, joined), wherever it begins (RP1 as approved); in the translations' own order (stored ones read beside) only one from a fast answer on", () => {
    register("ZZFULL3002");
    // Split between the provisional text's end and the provisional translation: one character each.
    expect(clean([["잠정 끝 Z", { fast: "Z" }]])).toBe(false);
    // Begun in a fast answer, going on in the words after it.
    expect(clean([[{ fast: "번역 Z" }, "Z"]])).toBe(false);
    // Only in the page's own words after a fast answer, or with none at all: not clean either (PR #302 r7).
    expect(clean([[{ fast: "번역." }, "앞 ZZ"]])).toBe(false);
    expect(clean([["앞 ZZ", { fast: "" }]])).toBe(false);
    // Stored translations alone at the end of the translations' order: #287's.
    expect(clean([[{ seen: "저장 ZZ" }, { fast: "" }]])).toBe(true);
    expect(clean([[{ seen: "저장 Z" }, { fast: "Z" }]])).toBe(false);
    // Begun only once each cell is escaped and joined.
    register('q\\"Q30000y');
    expect(clean([["값 q", { fast: '"' }]])).toBe(false);
  });

  it("r6: words only read beside (`seen` — stored translations): a value only in them is #287's; one reaching a fast answer or what is sent is not clean; a send window strict at its end", () => {
    register("ZZSEEN3006");
    expect(clean([[{ seen: "앞 ZZSEEN3006" }, { fast: "다음." }]])).toBe(true);
    expect(clean([[{ seen: "앞 ZZSEE" }, { fast: "N3006 다음." }]])).toBe(false);
    // What is sent last: any beginning of a value at the end from it on.
    expect(clean([["이전 Z", { fast: "Z" }]])).toBe(false);
    expect(clean([["이전 글", { fast: "보낸 문장 Z" }]])).toBe(false);
  });

  it("a lone surrogate escaped as JSON.stringify writes it", () => {
    register("ls\\ud83dZZ9");
    const lone = "ls\ud83d";
    expect(clean([[`${lone}ZZ9`]], [`${lone}ZZ9`])).toBe(false);
    expect(clean([[`앞 ${lone}`]], [`앞 ${lone}`])).toBe(false);
    expect(clean([[`앞 ${lone}뒤`]], [`앞 ${lone}뒤`])).toBe(true);
  });
});

describe("RP1, RP2: fast answers judged again before they are stored; a cancelled call goes again", () => {
  it("P1-2 (r4): a kept answer whose own end begins a value registered after it was kept: dropped at the next read and the promotion (each field as strict as at send)", async () => {
    let gated = true;
    const texts = { ...TEXTS, 100: "가".repeat(150), 101: "나나 짧은 말." };
    const t = await early({
      texts,
      hook: {
        translate: (x) => {
          const ids = body(x).lines.map((l) => l.id);
          const steps = answerWith(x, { "2.0": "앞 번역", "2.1": "번역 끝값" });
          return gated && ids.includes("2.0") ? [{ gate: "e300-field" } as const, ...steps] : steps;
        },
      },
    });
    closers.push(async () => releaseGate("e300-field"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    gated = false;
    releaseGate("e300-field");
    await t.app.meetings!.translationIdle();
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", text: "번역 끝값" });
    // Two characters of a value at the answer's end — too short for the window as a whole, not for a field.
    register("끝값QZ300LATER");
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }))).not.toContain("끝값");
    // Never stored from the fast path: confirmed, its line is sent again the usual way (#287 judges that answer).
    await feed(t, m, [3]);
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1", "2.1"]);
  });

  it("P1-3 (r5): lines without a translation between (failed for good): the last translation before them is the early answer's neighbour — the two making a value, never shown", async () => {
    register("TRENDXYZ13");
    const failing = new Set(["2.0", "2.1", "3.0"]);
    const t = await early({
      limits: { context: 0 },
      hook: {
        translate: (x) => [
          {
            text: JSON.stringify({
              translations: body(x)
                .lines.filter((l) => !failing.has(l.id))
                .map((l) => ({
                  id: l.id,
                  text: l.id === "1.0" ? "번역 TREND" : l.id === "3.1" ? "XYZ13 번역" : `[en] ${l.text}`,
                })),
            }),
          },
        ],
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    const sh = await shown(t, id);
    expect(sh["1.0"]).toEqual({ lang: "en", text: "번역 TREND" });
    for (const k of failing) expect(sh[k]).toEqual({ lang: "en", state: "failed" });
    expect(sentLines(t)).toContain("3.1");
    expect(sh["3.1"]).not.toHaveProperty("text");
    expect(JSON.stringify(await t.transcript(id))).not.toContain("XYZ13");
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }))).not.toContain("XYZ13");
  });

  it("P1 (r5): a back answer arriving before its front's (confirmed, under way), the two making a value: never shown — from the first read — nor stored; the line goes the confirmed way", async () => {
    register("TRENDXYZ12");
    let gated = true;
    const texts = { ...TEXTS, 100: "가".repeat(150), 101: "나나 짧은 말.", 200: "다".repeat(150) };
    const t = await early({
      texts,
      hook: {
        translate: (x) => {
          const ids = body(x).lines.map((l) => l.id);
          const steps = answerWith(x, { "2.0": "번역 TREND", "2.1": "XYZ12 번역" });
          return gated && ids.includes("2.0") ? [{ gate: "e300-late" } as const, ...steps] : steps;
        },
      },
    });
    closers.push(async () => releaseGate("e300-late"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    // 2.1's early answer first; 2.0's confirmed batch held: in order, 2.1's waits — no read shows it.
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    for (let k = 0; k < 20 && t.app.meetings!.translationRunning() > 1; k++) {
      expect(JSON.stringify(await t.transcript(id))).not.toContain("XYZ12");
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(t.app.meetings!.translationRunning()).toBe(1);
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }))).not.toContain("XYZ12");
    gated = false;
    releaseGate("e300-late");
    await t.app.meetings!.translationIdle();
    // 2.0 stored with "번역 TREND": the two in the translations' order would make the value — 2.1's answer dropped.
    const sh = await shown(t, id);
    expect(sh["2.1"]).toEqual({ lang: "en", state: "pending" });
    expect(JSON.stringify(await t.transcript(id))).not.toContain("XYZ12");
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }))).not.toContain("XYZ12");
    expect(rows(t, id).find((r) => r.seq === 2 && r.line_index === 1)).toBeUndefined();
    // P2-2 (r6): 2.1's meeting.translation_live once — dropped (a fixed code), never a success (1.0's is the one).
    const live = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meetingLive":"held"'));
    expect(live.filter((l) => l.includes('"meetingCode":"meeting_translation_failed"'))).toHaveLength(1);
    expect(live.filter((l) => !l.includes("meetingCode"))).toHaveLength(1);
    await feed(t, m, [3]);
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1", "2.1"]);
  });
  it("P1 (r5): stored in order too — the back line confirmed while its front's answer is under way: its early answer waits (not stored, not shown), then stored without a second call", async () => {
    let gated = true;
    const t = await early({
      hook: {
        translate: (x) =>
          gated && body(x).lines.some((l) => l.id === "2.0")
            ? answer(x, [{ gate: "e300-order" }])
            : undefined,
      },
    });
    closers.push(async () => releaseGate("e300-order"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    // 2.1 confirmed now (piece 3): a pass would store it — not before 2.0 has its answer.
    await upload(t, m, [3]);
    t.app.meetings!.wake();
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    expect(rows(t, id).find((r) => r.seq === 2 && r.line_index === 1)).toBeUndefined();
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    gated = false;
    releaseGate("e300-order");
    await t.app.meetings!.translationIdle();
    expect(rows(t, id).find((r) => r.seq === 2 && r.line_index === 1)).toMatchObject({ status: "done" });
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1"]);
  });
  it("P1-3 (r6): at send the window is strict at its end — a beginning of a value from the line before running to the end of the line to send: never sent early", async () => {
    // Begun only as the turn writes it (the quote escaped) — over 2.0's end and all of 2.1 (both held, safe as said).
    register('q\\"Z9끝ABCD');
    const texts = { ...TEXTS, 101: `${"가".repeat(140)} q"`, 200: "Z9끝" };
    const t = await early({ texts, limits: { context: 0 } });
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    // 2.0's own field ends in it; 2.1's window up to its line ends in it: neither is sent before it is confirmed.
    expect(sentLines(t).filter((l) => l !== "1.0")).toEqual([]);
  });

  it("P1-1 (r6): a front line on its last try (a call under way) still has an answer coming — the back answer waits from the first read", async () => {
    const t = await early({
      limits: { attempts: 1 },
      hook: {
        translate: (x) =>
          body(x).lines.some((l) => l.id === "2.0") ? answer(x, [{ gate: "e300-last" }]) : undefined,
      },
    });
    closers.push(async () => releaseGate("e300-last"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    releaseGate("e300-last");
    await t.app.meetings!.translationIdle();
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
  });

  it("P1-1 (r6): the default third try under way — the back answer waits from the first read", async () => {
    let tries = 0;
    const t = await early({
      hook: {
        translate: (x) => {
          if (!body(x).lines.some((l) => l.id === "2.0")) return undefined;
          return ++tries < 3
            ? [{ text: JSON.stringify({ translations: [] }) }]
            : answer(x, [{ gate: "e300-third" }]);
        },
      },
    });
    closers.push(async () => releaseGate("e300-third"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => {
      t.app.meetings!.wake();
      expect(tries).toBe(3);
    });
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    releaseGate("e300-third");
    await t.app.meetings!.translationIdle();
  });

  it("P2-1 (r6): lines of a revoked approval left without a translation (off, then on) never hold the new approval's answers back", async () => {
    const t = await early({ texts: { 100: "처음 발언.", 101: "둘째 발언.", 200: "새 발언." } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    for (const targetLang of [null, "en"]) {
      const r = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, { targetLang });
      expect(r.statusCode).toBe(200);
    }
    await feed(t, m, [2]);
    expect(sentLines(t)).toContain("2.0");
    const sh = await shown(t, id);
    expect(sh["1.0"]).toMatchObject({ state: "failed" });
    expect(sh["2.0"]).toHaveProperty("text");
  });

  it("P1-2 (r6): a value begun over several stored translations and completed by an early answer (the translations' own order, the whole meeting): never shown", async () => {
    register("TRENDXYZ14");
    const t = await early({
      limits: { context: 0 },
      hook: { translate: (x) => answerWith(x, { "1.0": "번역 TR", "2.0": "END", "2.1": "XYZ14 번역" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(sentLines(t)).toContain("2.1");
    expect((await shown(t, id))["2.0"]).toEqual({ lang: "en", text: "END" });
    expect((await shown(t, id))["2.1"]).not.toHaveProperty("text");
    expect(JSON.stringify(await t.transcript(id))).not.toContain("XYZ14");
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }))).not.toContain("XYZ14");
  });

  it("P2-2 (r6): an early answer's meeting.translation_live — once: when it may first be shown, or when it is dropped", async () => {
    const held = (t: Awaited<ReturnType<typeof early>>) =>
      t.log
        .join("")
        .split("\n")
        .filter((l) => l.includes('"meeting.translation_live"') && l.includes('"meetingLive":"held"'));
    let gated = true;
    const t = await early({
      hook: {
        translate: (x) =>
          gated && body(x).lines.some((l) => l.id === "2.0") ? answer(x, [{ gate: "e300-log" }]) : undefined,
      },
    });
    closers.push(async () => releaseGate("e300-log"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    // 2.1's kept, waiting in order: not logged yet (only 1.0's, shown before).
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    expect(held(t).length).toBeLessThanOrEqual(1);
    gated = false;
    releaseGate("e300-log");
    await t.app.meetings!.translationIdle();
    await shown(t, id);
    await shown(t, id);
    expect(held(t)).toHaveLength(2);
    for (const l of held(t)) expect(l).not.toContain("meetingCode");
  });

  it("P1 (r7): a line before still to get its answer (1.0 to be tried again), one stored after it (2.0): the early answer after them (2.1) waits — first read and storing", async () => {
    let fillFront = false;
    const t = await early({
      limits: { backoffMs: 1000 },
      hook: {
        translate: (x) => [
          {
            text: JSON.stringify({
              translations: body(x)
                .lines.filter((l) => l.id !== "1.0" || fillFront)
                .map((l) => ({ id: l.id, text: l.id === "2.0" ? "중간" : "응답" })),
            }),
          },
        ],
      },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    await feed(t, m, [2]);
    let sh = await shown(t, id);
    expect(sh["1.0"]).toEqual({ lang: "en", state: "pending" });
    expect(sh["2.0"]).toEqual({ lang: "en", text: "중간" });
    expect(sentLines(t)).toContain("2.1");
    expect(sh["2.1"]).toEqual({ lang: "en", state: "pending" });
    // 2.1 confirmed (piece 3) while 1.0 still waits its next try: not stored either.
    await feed(t, m, [3]);
    expect(rows(t, id).find((r) => r.seq === 2 && r.line_index === 1)).toBeUndefined();
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    // 1.0 answered at its next try: then 2.1's kept answer goes — no second call for it.
    fillFront = true;
    t.clock.t += 2000;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    sh = await shown(t, id);
    expect(sh["1.0"]).toEqual({ lang: "en", text: "응답" });
    expect(sh["2.1"]).toEqual({ lang: "en", text: "응답" });
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1"]);
  });

  it("P2 (r7): the server closing with an early answer still waiting its turn: its drop logged, once", async () => {
    const t = await early({
      hook: {
        translate: (x) =>
          body(x).lines.some((l) => l.id === "2.0") ? answer(x, [{ gate: "e300-close" }]) : undefined,
      },
    });
    closers.push(async () => releaseGate("e300-close"));
    const m = await create(t, { targetLang: "en" });
    await upload(t, m, [1, 2]);
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.1"));
    await vi.waitFor(() => expect(t.app.meetings!.translationRunning()).toBe(1));
    expect((await shown(t, m.conversation.id))["2.1"]).toEqual({ lang: "en", state: "pending" });
    await t.app.meetings!.close();
    const held = t.log
      .join("")
      .split("\n")
      .filter((l) => l.includes('"meetingLive":"held"'));
    // 1.0's (shown, then stored) and 2.1's (dropped at the close).
    expect(held).toHaveLength(2);
    expect(held.filter((l) => l.includes('"meetingCode":"meeting_translation_failed"'))).toHaveLength(1);
  });

  it("RP2: an early call cancelled by a usage limit (RF2) is sent again once it passes", async () => {
    let gated = true;
    const t = await early({
      needsConnection: true,
      hook: { translate: (x) => (gated ? answer(x, [{ gate: "e300-cancel" }]) : undefined) },
    });
    closers.push(async () => releaseGate("e300-cancel"));
    const c = connect(t);
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1]);
    await vi.waitFor(() => expect(turns(t)).toHaveLength(1));
    t.app.connections!.store.recordLimit(
      c.personal,
      `model:${MEETING_TRANSLATION_MODEL}`,
      t.clock.t + 60_000,
      t.clock.t,
    );
    t.app.meetings!.wake();
    expect(t.app.meetings!.translationRunning()).toBe(0);
    gated = false;
    releaseGate("e300-cancel");
    t.clock.t += 120_000;
    t.app.meetings!.wake();
    await t.app.meetings!.translationIdle();
    expect(sentLines(t)).toEqual(["1.0", "1.0"]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
  });
});

export type { App };
