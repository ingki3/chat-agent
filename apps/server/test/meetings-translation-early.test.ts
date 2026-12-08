import { afterEach, describe, expect, it, vi } from "vitest";
import { MEETING_TRANSLATION_MODEL } from "@agentlee/shared";
import type { StartContext } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { fieldsClean, judgeCells } from "../src/meetings/translate.js";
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
 * #300 (B, 0, RQ1): held lines translated at their piece's commit — only those wholly before the safe end (no
 * registered value can begin in them with the words to come: `knownSafeEnd`, the stream scanner's own short-prefix
 * rule) — in the meeting's usual batch, in line order; their answer stored at once by the usual write (the fingerprint
 * of what was sent) and from there #287's (shown, masked, rescrubbed, made again when its words read otherwise). What
 * is sent is read again after the session opened. FakeRuntime and a scripted runner only; synthetic values only.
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

describe("#300 (B2, RQ1): the early answer — stored at once, a translation like any other", () => {
  it("each line is sent once: its early answer is stored at once and stays good once its piece's words are confirmed (no second call)", async () => {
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
      "3.1:done:1",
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

describe("#300 (B3): the end, a stop, off, a deletion, a restart", () => {
  it("a stop after an early answer was stored: what was translated stays (as any stored translation)", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: `[en] ${TEXTS[100]}` });
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, { reason: "user" });
    await t.idle();
    await t.app.meetings!.translationIdle();
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}`)).toEqual(["1.0:done"]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
    expect(sentLines(t)).toEqual(["1.0"]);
    expect(t.app.meetings!.translationTracked()).toMatchObject({ jobs: 0, unsaved: 0 });
  });

  it("turned off after an early answer was stored: what was translated stays shown (RD1); nothing more sent", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    const off = await t.api(t.f.cookies.owner, "PUT", `/api/meetings/${id}/translation`, {
      targetLang: null,
    });
    expect(off.statusCode).toBe(200);
    await feed(t, m, [2]);
    expect(rows(t, id).map((r) => `${r.seq}.${r.line_index}:${r.status}`)).toEqual(["1.0:done"]);
    expect(sentLines(t)).toEqual(["1.0"]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", text: `[en] ${TEXTS[100]}` });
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

  it("a restart: a translation whose line is gone with the held words is removed at the start's judgment (never shown); nothing sent again", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect((await shown(t, id))["1.0"]).toMatchObject({ text: `[en] ${TEXTS[100]}` });
    // A held line's row whose words the restart loses (as a crash would): a row of a line that will not be there.
    t.db.$client
      .prepare(
        "insert into meeting_translations (meeting_id, seq, line_index, target_lang, text, source_fp, ctx_seq, ctx_index, end_seq, end_index, status, attempts, error_code, created_at, updated_at) select meeting_id, 9, 0, target_lang, '[en] 잃은 줄', source_fp, 9, 0, 9, 0, status, attempts, error_code, created_at, updated_at from meeting_translations where meeting_id = ? and seq = 1",
      )
      .run(id);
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
    // The lost line's row removed; a line still there keeps its own (its words read the same).
    expect(
      t.db.$client
        .prepare(
          "select seq, line_index from meeting_translations where meeting_id = ? order by seq, line_index",
        )
        .all(id),
    ).toEqual([{ seq: 1, line_index: 0 }]);
    expect(JSON.stringify(await later.transcript(id))).not.toContain("잃은 줄");
    expect(rt2.turnLog.filter((x) => isTranslation(x.input))).toEqual([]);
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
  it("RQ1 (r8): a stored translation and an early answer making a value's first 8 characters: masked as #287 masks them — GET, the stream and the database, the same as with the confirmed path alone", async () => {
    register("갑을병정무기경신임계");
    const texts = {
      ...TEXTS,
      100: `${"가".repeat(150)}`,
      101: `둘째 짧은 줄${"나".repeat(12)}`,
      200: `셋째 짧은 줄${"다".repeat(12)}`,
    };
    const run = async (early: boolean) => {
      const t = await app({
        early,
        texts,
        // Lines after 2.1 get no translation: the two end the translations' own order (as in the review's case).
        hook: {
          translate: (x) => [
            {
              text: JSON.stringify({
                translations: body(x)
                  .lines.filter((l) => ["1.0", "2.0", "2.1"].includes(l.id))
                  .map((l) => ({
                    id: l.id,
                    text: l.id === "2.0" ? "갑을병정" : l.id === "2.1" ? "무기경신" : "앞",
                  })),
              }),
            },
          ],
        },
      });
      const m = await create(t, { targetLang: "en" });
      const id = m.conversation.id;
      await feed(t, m, [1, 2, 3]);
      for (const read of [
        JSON.stringify(await t.transcript(id)),
        JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true })),
        JSON.stringify(rows(t, id)),
      ])
        expect(read).not.toContain("무기경신");
      const sh = await shown(t, id);
      return [sh["2.0"], sh["2.1"]];
    };
    expect(await run(true)).toEqual(await run(false));
  });
  it("RQ1: an early answer next to a stored translation it completes a value with: masked jointly by #287 (never shown plain)", async () => {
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
    expect(sentLines(t)).toContain("2.1");
    for (const read of [JSON.stringify(await shown(t, id)), JSON.stringify(rows(t, id))]) {
      expect(read).not.toContain("XYZ12");
      expect(read).not.toContain("TREND");
    }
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

  it("P2: turned off — what was translated stays shown: a confirmed line's and a held line's (its early batch stored at once)", async () => {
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
    expect(sh["2.1"]).toEqual({ lang: "en", text: `[en] ${texts[200]}` });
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

  it("P2-3 (r9): a held line left out of the answer is a failed try — #287's tries: never sent beyond them", async () => {
    let n = 0;
    const t = await early({
      limits: { attempts: 1 },
      hook: { translate: (x) => (n++ === 0 ? [{ text: JSON.stringify({ translations: [] }) }] : answer(x)) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    expect((await shown(t, id))["1.0"]).toEqual({ lang: "en", state: "failed" });
    await feed(t, m, [2]);
    expect(rows(t, id).find((r) => r.seq === 1)).toMatchObject({ status: "failed", attempts: 1 });
    expect(sentLines(t).filter((l) => l === "1.0")).toEqual(["1.0"]);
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
});

describe("RP1, RQ1, RQ2: the fast paths' checks", () => {
  const fields = (f: string[]) => fieldsClean(f, knownSecrets);
  const judge = (texts: string[], marks: ([number, number] | undefined)[]) =>
    judgeCells(texts, marks, knownSecrets);

  it("a field: no value whole or begun (a prefix of any length at its end) — raw and serialized", () => {
    register("ZZFULL3001");
    expect(fields(["앞 Z"])).toBe(false);
    expect(fields(["앞 문장."])).toBe(true);
    register('q\\"Q30000x');
    expect(fields(['값 q"Q30000x 끝'])).toBe(false);
    expect(fields(['값 q"'])).toBe(false);
    expect(fields(["[숨김] 뒤"])).toBe(false);
  });

  it("a lone surrogate escaped as JSON.stringify writes it", () => {
    register("ls\\ud83dZZ9");
    const lone = "ls\ud83d";
    expect(fields([`${lone}ZZ9`])).toBe(false);
    expect(fields([`앞 ${lone}`])).toBe(false);
    expect(fields([`앞 ${lone}뒤`])).toBe(true);
  });

  it("the page's cells: a value touching what is marked — dirty; begun only at the page's end past every mark — hold; else clean (raw and as each cell is written)", () => {
    register("ZZPAGE3008");
    // A value from a cell before the mark into it.
    expect(judge(["앞 ZZPA", "GE3008 문장."], [undefined, [0, 12]])).toBe("dirty");
    // A value only in cells not marked: the page masks it; the mark is untouched.
    expect(judge(["앞 ZZPAGE3008 끝.", "보낼 문장."], [undefined, [0, 6]])).toBe("clean");
    // A beginning at the page's end, past the mark: hold; one reaching back into it: dirty.
    expect(judge(["보낼 문장.", " 다음 ZZ"], [[0, 6], undefined])).toBe("hold");
    expect(judge(["보낼 문장 ZZ"], [[0, 8]])).toBe("dirty");
    // A masked word in what is marked.
    expect(judge(["[숨김] 문장."], [[0, 9]])).toBe("dirty");
    // Begun only once each cell is escaped and joined.
    register('q\\"Q30000y');
    expect(judge(["값 q", '"Q3'], [undefined, [0, 3]])).toBe("dirty");
    expect(judge(["보낼 문장.", "값 q", '"Q3'], [[0, 6], undefined, undefined])).toBe("hold");
  });
});

describe("RP1, RP2: fast answers judged again before they are stored; a cancelled call goes again", () => {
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

  it("P2-1 (r6): off, then on: what was translated stays shown; the new approval's lines are translated", async () => {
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
    expect(sh["1.0"]).toHaveProperty("text");
    expect(sh["2.0"]).toHaveProperty("text");
  });
  it("P1-2 (r6): a value over several stored translations completed by an early answer: masked jointly by #287 (never shown plain)", async () => {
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
    for (const read of [
      JSON.stringify(await t.transcript(id)),
      JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true })),
      JSON.stringify(rows(t, id)),
    ])
      expect(read).not.toContain("XYZ14");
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

describe("PR #302 r9 (B in the usual batch)", () => {
  it("P1-1: the meeting's one batch at a time, in line order — the held line's answer never stored or shown before the line before it has its own", async () => {
    let gated = true;
    const t = await early({
      hook: {
        translate: (x) => [
          ...(gated && body(x).lines.some((l) => l.id === "2.0") ? [{ gate: "e300-r9-order" } as const] : []),
          ...answerWith(x, { "2.0": "첫 번역", "2.1": "둘째 번역" }),
        ],
      },
    });
    closers.push(async () => releaseGate("e300-r9-order"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    await upload(t, m, [2, 3]);
    await vi.waitFor(() => expect(sentLines(t)).toContain("2.0"));
    const done = () =>
      rows(t, id)
        .filter((r) => r.status === "done")
        .map((r) => `${r.seq}.${r.line_index}`);
    expect(done()).not.toContain("2.0");
    expect(done()).not.toContain("2.1");
    const sh = await shown(t, id);
    expect(sh["2.1"]).not.toHaveProperty("text");
    expect(JSON.stringify(t.app.meetings!.snapshot(id, { provisional: true }))).not.toContain("둘째 번역");
    gated = false;
    releaseGate("e300-r9-order");
    await t.app.meetings!.translationIdle();
    expect(done()).toEqual(expect.arrayContaining(["2.0", "2.1"]));
  });

  it("P1-2: each piece's commit starts one batch at most, as without early batches (base) — its boundary at the safe end instead of the release", async () => {
    const perPiece = async (early: boolean) => {
      const t = await app({ early });
      const m = await create(t, { targetLang: "en" });
      const counts: number[] = [];
      for (const seq of [1, 2, 3, 4]) {
        const before = turns(t).length;
        await feed(t, m, [seq]);
        counts.push(turns(t).length - before);
      }
      return { counts, batches: turns(t).map((x) => body(x.input).lines.map((l) => l.id)) };
    };
    const base = await perPiece(false);
    const head = await perPiece(true);
    for (const n of [...base.counts, ...head.counts]) expect(n).toBeLessThanOrEqual(1);
    expect(head.batches.length).toBeLessThanOrEqual(base.batches.length + 1);
    // Base: 1.0 waits for piece 2 (one batch 1.0–2.0); with B it goes at piece 1, and each later batch ends at the safe
    // end (the held line) instead of the release.
    expect(base.batches[0]).toEqual(["1.0", "2.0"]);
    expect(head.batches.slice(0, 2)).toEqual([["1.0"], ["2.0", "2.1"]]);
  });

  it("P2-4: the start's clean-up of translations whose lines are gone, failing once, is tried again on the next pass", async () => {
    const t = await early();
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1]);
    await t.app.close();
    closers.pop();
    // A row of a line that will not be there after the restart.
    t.db.$client
      .prepare(
        "insert into meeting_translations (meeting_id, seq, line_index, target_lang, text, source_fp, ctx_seq, ctx_index, end_seq, end_index, status, attempts, error_code, created_at, updated_at) select meeting_id, 9, 0, target_lang, '[en] 잃은 줄', source_fp, 9, 0, 9, 0, status, attempts, error_code, created_at, updated_at from meeting_translations where meeting_id = ? and seq = 1",
      )
      .run(id);
    // Its first delete fails (the database briefly unwritable).
    const del = t.db.delete.bind(t.db);
    let failed = false;
    vi.spyOn(t.db, "delete").mockImplementation(((table: Parameters<typeof del>[0]) => {
      if (!failed) {
        failed = true;
        throw new Error("synthetic delete failure");
      }
      return del(table);
    }) as typeof t.db.delete);
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: runtime({}),
      script: { texts: TEXTS },
      translation: { backoffMs: 0 },
    });
    await later.idle();
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    expect(failed).toBe(true);
    expect(
      t.db.$client
        .prepare("select count(*) as n from meeting_translations where meeting_id = ? and seq = 9")
        .get(id),
    ).toEqual({ n: 0 });
  });
});
