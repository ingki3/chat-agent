import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import type { StartContext } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { closers, start } from "./helpers/meeting-app.js";
import { batchFp } from "../src/meetings/translate.js";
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

  it("P1 (r1, r2): a line the page shows masked by the shown order (its end and its translation's start) is never sent again, not even as context; what is stored is fingerprinted as sent", async () => {
    register("끝값AB300XYZ");
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(140)} 끝값AB`,
      101: `둘째 ${"나".repeat(140)}`,
      200: `셋째 ${"다".repeat(140)}`,
    };
    const t = await early({
      texts,
      // The confirmed batch first, the early one after it (one place): its context then holds 1.0 translated.
      limits: { concurrent: 1 },
      hook: { translate: (x) => answerWith(x, { "1.0": "300XYZ 번역" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // The page shows 1.0's end masked with its translation's start.
    const tr = await t.transcript(id);
    expect(JSON.stringify(tr)).not.toContain("끝값AB");
    expect(JSON.stringify(tr)).not.toContain("300XYZ");
    const later = turns(t).find((x) => body(x.input).lines.some((l) => l.id === "2.1"))!;
    // 1.0 left out of its context (only the lines after it): never sent plain where the page masks it.
    expect(body(later.input).context.map((l) => l.id)).toEqual(["2.0"]);
    for (const x of turns(t).slice(1)) expect(x.input).not.toContain("끝값AB");
    // 2.1 stored from its kept answer once confirmed: its fingerprint is the one of what its turn really sent.
    await feed(t, m, [3]);
    const sent = body(later.input);
    const asLines = (ls: { id: string; text: string }[]) =>
      ls.map((l) => {
        const [seq, index] = l.id.split(".").map(Number);
        return { seq: seq!, index: index!, text: l.text, lang: "ko", released: true };
      });
    const row = t.db.$client
      .prepare(
        "select source_fp as fp from meeting_translations where meeting_id = ? and seq = 2 and line_index = 1",
      )
      .get(id) as { fp: string };
    expect(row.fp).toBe(batchFp("ko", "en", asLines([...sent.context, ...sent.lines])));
    expect(sentLines(t).filter((l) => l === "2.1")).toEqual(["2.1"]);
  });

  it("P1: two early answers holding one value between them are masked as one text before they are stored (GET)", async () => {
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
    // Both still held: kept in memory, not stored.
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}`)).not.toContain("2.0");
    const tr = JSON.stringify(await t.transcript(id));
    expect(tr).not.toContain("zzSPLITe");
    expect(tr).not.toContain("arly300");
    expect(tr).toContain("[숨김]");
    const snap = JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }));
    expect(snap).not.toContain("zzSPLITe");
  });

  it("P1 (r2): only the first of two kept answers holding one value stored: the row, GET and the stream hold no part of it", async () => {
    const value = "zzSPLITearly300";
    register(value);
    const texts = {
      ...TEXTS,
      100: "가".repeat(150),
      101: "나".repeat(20),
      200: "다".repeat(60),
      201: "라".repeat(50),
      300: "마".repeat(50),
    };
    const t = await early({
      texts,
      hook: { translate: (x) => answerWith(x, { "2.0": "앞 zzSPLITe", "2.1": "arly300 뒤" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3]);
    // 2.0 confirmed and stored; 2.1 still held, its answer kept.
    const tr = await t.transcript(id);
    expect(tr.liveTail.map((l) => `${l.seq}.${l.index}`)).toContain("2.1");
    const r = rows(t, id).find((x) => x.seq === 2 && x.line_index === 0)!;
    expect(r.status).toBe("done");
    expect(r.text).not.toContain("zzSPLITe");
    expect(r.text).not.toContain("zzSPLIT");
    const shownNow = JSON.stringify(tr);
    expect(shownNow).not.toContain("zzSPLIT");
    expect(shownNow).not.toContain("arly300");
    const snap = JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }));
    expect(snap).not.toContain("zzSPLIT");
    expect(snap).not.toContain("arly300");
  });

  it("P1 (r2): a value escaping makes over two held lines (whole only in JSON form): the front line's field carries none of it", async () => {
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
    const front = turns(t).find((x) => body(x.input).lines.some((l) => l.id === "2.0"))!;
    const field = body(front.input).lines[0]!.text;
    expect(field).toContain("[숨김]");
    expect(field).not.toContain("zq");
    for (const x of turns(t)) {
      expect(x.input).not.toContain("Ku300");
      expect(x.input).not.toContain('zq\\"');
    }
  });

  it("P2 (r2): an early answer dropped because a value may now begin at its end is sent again once the line is safe again", async () => {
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
    // The next words did not make the value: 1.0 still held, safe again — sent early again.
    await feed(t, m, [2]);
    expect(t.app.meetings!.transcript(id)!.liveTail!.map((l) => `${l.seq}.${l.index}`)).toContain("1.0");
    expect(sentLines(t).filter((l) => l === "1.0")).toEqual(["1.0", "1.0"]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", text: `[en] ${texts[100]}` });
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
    await vi.waitFor(async () =>
      expect((await shown(t, id))["2.1"]).toMatchObject({ text: `[en] ${TEXTS[200]}` }),
    );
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
    const texts = { ...TEXTS, 101: `${value} ${"나".repeat(140)}` };
    let gated = true;
    const t = await early({
      texts,
      limits: { context: 0 },
      hook: {
        translate: (x) =>
          gated && body(x).lines.some((l) => l.id === "2.0") ? answer(x, [{ gate: "e300-one" }]) : undefined,
      },
    });
    closers.push(async () => releaseGate("e300-one"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    // 2.0's confirmed batch held at its gate; 2.1's early answer kept (no context: it does not read 2.0).
    await vi.waitFor(async () =>
      expect((await shown(t, id))["2.1"]).toMatchObject({ text: `[en] ${TEXTS[200]}` }),
    );
    register(value);
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
    gated = false;
    releaseGate("e300-one");
    await t.app.meetings!.translationIdle();
    expect((await shown(t, id))["2.1"]).toEqual({ lang: "en", text: `[en] ${TEXTS[200]}` });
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

  it("P2: a turn refused as it is (a value across two fields) is remembered — no session opened again for it", async () => {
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
    const refused = () => opened() - turns(t).length;
    expect(refused()).toBe(1);
    for (let i = 0; i < 3; i++) {
      t.app.meetings!.wake();
      await t.app.meetings!.translationIdle();
    }
    expect(refused()).toBe(1);
    for (const x of turns(t)) expect(x.input).not.toContain(across);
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

export type { App };
