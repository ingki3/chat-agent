import { afterEach, describe, expect, it, vi } from "vitest";
import { batchFp } from "../src/meetings/translate.js";
import { releaseGate, typedText } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownMasks } from "../src/secrets/known.js";
import { closers, start } from "./helpers/meeting-app.js";
import {
  answerWith,
  app,
  create,
  feed,
  inFlight,
  isTranslation,
  register,
  rows,
  runtime,
  TEXTS,
  turns,
  upload,
} from "./helpers/translation-app.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * #297 in 회의록 모드: a meeting's words as stored (`meeting_pieces.segments`, the issue's own case) and as shown (the
 * transcript answer, the live stream), and its translations — masked as they really are written. Scripted Whisper and
 * the FakeRuntime; synthetic values only.
 */

/** [registered value, raw text that holds it only once JSON-escaped]. */
const FORMS: [string, string][] = [
  ["SYN297aa\\\\", "SYN297aa\\"],
  ['SYN297bb\\"', 'SYN297bb"'],
  ["SYN297cc\\n", "SYN297cc\n"],
  ["SYN297dd\\u0001", "SYN297dd\u0001"],
  ["SYN297ee\\ud800", "SYN297ee\ud800"],
];
const VALUES = FORMS.map(([v]) => v);
const RAWS = FORMS.map(([, raw]) => `앞말 ${raw} 뒷말`).join(" / ");
const A = "SYN297ffAB";
const B = "Kc[숨김]Rd";

const holds = (s: string) => knownMasks(s, { all: true, tail: false }).length > 0;
/** Registered (P1-7): the value is found whole in itself. */
const isRegistered = (v: string) =>
  knownMasks(v, { all: true, tail: false }).some(([a, b]) => a === 0 && b === v.length);
/** A translation turn's JSON body (its context and lines as sent). */
const sentBody = (input: string) =>
  JSON.parse(typedText(input).trim().split("\n")[1]!) as {
    context: { id: string; text: string }[];
    lines: { id: string; text: string }[];
  };

describe("a meeting's words as stored and shown (C1, C2)", () => {
  it("segments, the transcript answer and the live stream hold no form", async () => {
    register(...VALUES);
    expect(VALUES.filter(isRegistered)).toHaveLength(5);
    const t = await app({ texts: { ...TEXTS, 100: `${RAWS} ${"가".repeat(40)}` } });
    const m = await create(t, {});
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    const segs = t.db.$client.prepare("select segments from meeting_pieces where meeting_id = ?").all(id) as {
      segments: string | null;
    }[];
    expect(segs.some((r) => r.segments?.includes("뒷말"))).toBe(true);
    for (const r of segs) if (r.segments) expect(holds(r.segments)).toBe(false);
    const tr = await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}/transcript`);
    expect(tr.statusCode).toBe(200);
    expect(tr.body).toContain("뒷말");
    expect(holds(tr.body)).toBe(false);
    const sse = await t.api(t.f.cookies.owner, "GET", `/api/meetings/${id}/events`);
    expect(sse.body).toContain("event: meeting");
    expect(holds(sse.body)).toBe(false);
  });
});

describe("nothing to mask: a meeting's words stored byte for byte as before (C8)", () => {
  it("the same segments with and without an unrelated value registered", async () => {
    const t = await app({});
    const segs = async () => {
      const m = await create(t, {});
      await upload(t, m, [1, 2]);
      expect((await t.finish(m, 2)).statusCode).toBe(200);
      await t.settle(m.conversation.id);
      return (
        t.db.$client
          .prepare("select segments from meeting_pieces where meeting_id = ? order by seq")
          .all(m.conversation.id) as { segments: string | null }[]
      ).map((r) => r.segments);
    };
    const before = await segs();
    register("UNRELATED297zz");
    const after = await segs();
    expect(after.some((x) => x?.includes("둘째"))).toBe(true);
    expect(after).toEqual(before);
  });
});

describe("translations (C5)", () => {
  it("ⓐ the last masking before a translation is stored makes no other value", async () => {
    register(A, B);
    expect([A, B].filter(isRegistered)).toHaveLength(2);
    const t = await app({ hook: { translate: (x) => answerWith(x, { "1.0": `앞 Kc${A}Rd 뒤` }) } });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const rs = rows(t, m.conversation.id);
    expect(rs.some((r) => r.text?.includes("앞"))).toBe(true);
    for (const r of rs) if (r.text) expect(holds(r.text)).toBe(false);
  });

  it("ⓑ a value only the sent turn's JSON held, registered after: that batch's translation hidden, sent again masked — once", async () => {
    const [value, raw] = FORMS[1]!;
    let answers = 0;
    const t = await app({
      texts: { ...TEXTS, 100: `${raw} ${"가".repeat(140)}` },
      // One line a batch, no context: only line 1.0's turn holds it.
      limits: { lines: 1, context: 0 },
      hook: { translate: (x) => answerWith(x, { "1.0": `OLD297-${++answers}` }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    await t.app.meetings!.translationIdle();
    expect(JSON.stringify(rows(t, id))).toContain("OLD297-1");
    const before = turns(t).length;
    // The turn as it went held it (not registered then) — that one only.
    expect(turns(t).filter((x) => x.input.includes(value))).toHaveLength(1);
    register(value);
    expect(isRegistered(value)).toBe(true);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    // The first translation is gone (its input held the value), shown nowhere.
    const tr = await t.transcript(id);
    expect(JSON.stringify(tr)).not.toContain("OLD297-1");
    expect(JSON.stringify(rows(t, id))).not.toContain("OLD297-1");
    // Sent again exactly once — line 1.0 alone, the turn as it goes holding no registered value — and kept.
    const again = turns(t).slice(before);
    expect(again).toHaveLength(1);
    expect(sentBody(again[0]!.input).lines.map((l) => l.id)).toEqual(["1.0"]);
    expect(holds(again[0]!.input)).toBe(false);
    expect(JSON.stringify(rows(t, id))).toContain(`OLD297-${before + 1}`);
  });

  it("ⓑ across two lines' fields (the JSON syntax between them), registered after: that translation hidden", async () => {
    const value = 'endA297"},{"id":"2.0","text":"startB297';
    const t = await app({
      texts: { ...TEXTS, 100: `${"가".repeat(140)} endA297`, 101: `startB297 ${"가".repeat(140)}` },
      hook: { translate: (x) => answerWith(x, { "1.0": "SPLIT297-1", "2.0": "SPLIT297-2" }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    // Both lines went in one batch: its turn held the value across their fields.
    expect(turns(t).some((x) => x.input.includes(value))).toBe(true);
    expect(JSON.stringify(rows(t, id))).toContain("SPLIT297-");
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    expect(JSON.stringify(await t.transcript(id))).not.toContain("SPLIT297-");
    expect(JSON.stringify(rows(t, id))).not.toContain("SPLIT297-");
  });

  it("ⓑ registered while its batch is in flight: its answer is never stored (the line goes again, masked)", async () => {
    const [value, raw] = FORMS[0]!;
    let batch = 0;
    const t = await app({
      texts: { ...TEXTS, 100: `${raw} ${"가".repeat(140)}` },
      hook: {
        translate: (x) =>
          ++batch === 1
            ? [{ gate: "r297-flight" }, ...answerWith(x, { "1.0": "FLIGHT297" })]
            : answerWith(x, { "1.0": `AGAIN297-${batch}` }),
      },
    });
    closers.push(async () => releaseGate("r297-flight"));
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await upload(t, m, [1, 2]);
    await inFlight(t);
    register(value);
    releaseGate("r297-flight");
    await t.app.meetings!.translationIdle();
    expect(JSON.stringify(rows(t, id))).not.toContain("FLIGHT297");
    expect(JSON.stringify(await t.transcript(id))).not.toContain("FLIGHT297");
    // Sent again with the value masked in the turn as it goes: that answer is the one kept.
    expect(JSON.stringify(rows(t, id))).toContain("AGAIN297-");
    const again = turns(t).slice(1);
    expect(again.length).toBeGreaterThan(0);
    expect(again.filter((x) => sentBody(x.input).lines.some((l) => l.id === "1.0"))).toHaveLength(1);
    for (const x of again) expect(holds(x.input)).toBe(false);
  });

  it("ⓑ restarted: a meeting of the earlier start is never sent again — its stale translations only removed (P1-2)", async () => {
    const [value, raw] = FORMS[1]!;
    const texts = { ...TEXTS, 100: `${raw} ${"가".repeat(140)}` };
    const t = await app({ texts, hook: { translate: (x) => answerWith(x, { "1.0": "BOOT297" }) } });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    await t.app.meetings!.translationIdle();
    expect(JSON.stringify(rows(t, id))).toContain("BOOT297");
    expect(turns(t).some((x) => x.input.includes(value))).toBe(true);
    await t.app.close();
    closers.pop();
    const rt = runtime({});
    const later = await start({
      db: t.db,
      dataDir: t.dataDir,
      family: t.f,
      runtime: rt,
      script: { texts },
      translation: { backoffMs: 0 },
    });
    await later.idle();
    expect(later.app.meetings!.get(id)?.translationHalted).toBeNull();
    register(value);
    await later.app.storedRescrub!.idle();
    later.app.meetings!.wake();
    await later.app.meetings!.translationIdle();
    // Not one translation turn from this start; the stale translation is removed, not made again.
    expect(rt.turnLog.filter((x) => isTranslation(x.input))).toHaveLength(0);
    expect(JSON.stringify(rows({ ...later, rt } as never, id))).not.toContain("BOOT297");
    expect(JSON.stringify(await later.transcript(id))).not.toContain("BOOT297");
  });

  it("ⓑ rows stored before #297 at the default batch size: a shorter context than the batch filled is no candidate (P1-3, PR #346 r2)", async () => {
    let n = 0;
    const t = await app({
      hook: {
        translate: (x) =>
          answerWith(x, Object.fromEntries(sentBody(x).lines.map((l) => [l.id, `DEF297-${l.id}-${++n}`]))),
      },
    });
    const m = await create(t, { sourceLang: "ko", targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2, 3, 4]);
    expect((await t.finish(m, 4)).statusCode).toBe(200);
    await t.settle(id);
    await t.app.meetings!.translationIdle();
    // A batch whose context the builder filled to the cap (3), starting after the meeting's first line.
    const first = sentBody(turns(t)[0]!.input).lines[0]!.id;
    const full = turns(t)
      .map((x) => sentBody(x.input))
      .find((b) => b.context.length === 3 && b.context[0]!.id !== first);
    expect(full, "a batch with a full context after the first line").toBeDefined();
    const [, c1, c2] = full!.context as [
      { id: string; text: string },
      { id: string; text: string },
      { id: string; text: string },
    ];
    const line = (x: { id: string; text: string }) => {
      const [seq, index] = x.id.split(".").map(Number) as [number, number];
      return { seq, index, text: x.text, released: true, lang: "ko" as const };
    };
    // Every row of that batch as stored before #297.
    const legacy = batchFp("ko", "en", [...full!.context, ...full!.lines].map(line));
    const update = t.db.$client.prepare(
      "update meeting_translations set source_fp = ? where meeting_id = ? and seq = ? and line_index = ?",
    );
    for (const l of full!.lines) {
      const [seq, index] = l.id.split(".").map(Number) as [number, number];
      expect(update.run(legacy, id, seq, index).changes).toBe(1);
    }
    const kept = rows(t, id)
      .filter((r) => full!.lines.some((l) => l.id === `${r.seq}.${r.line_index}`))
      .map((r) => r.text);
    expect(kept.length).toBe(full!.lines.length);
    const before = turns(t).length;
    // A value only a shorter context makes (two of its three lines, the third translated): a split the builder never
    // made for this batch — its lines before the range were there to fill the context.
    const value = `${c1.text.slice(-1)}"}],"lines":[{"id":"${c2.id}"`;
    expect(
      turns(t).some((x) => x.input.includes(value) && sentBody(x.input).lines[0]!.id === full!.lines[0]!.id),
    ).toBe(false);
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    // Still valid: kept as they were, shown, never sent again.
    const now = rows(t, id)
      .filter((r) => full!.lines.some((l) => l.id === `${r.seq}.${r.line_index}`))
      .map((r) => r.text);
    expect(now).toEqual(kept);
    const shownText = JSON.stringify(await t.transcript(id));
    for (const k of kept) expect(shownText).toContain(k!);
    expect(
      turns(t)
        .slice(before)
        .filter((x) => sentBody(x.input).lines.some((l) => full!.lines.some((f) => f.id === l.id))),
    ).toEqual([]);
  });

  it("ⓑ a row stored before #297 (its split not stored): judged on the splits its batch could have had only (P1-3)", async () => {
    let n = 0;
    const t = await app({
      limits: { lines: 1 },
      hook: {
        // Every answer its own (a line made again reads differently).
        translate: (x) =>
          answerWith(x, Object.fromEntries(sentBody(x).lines.map((l) => [l.id, `LEG297-${l.id}-${++n}`]))),
      },
    });
    const m = await create(t, { sourceLang: "ko", targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.settle(id);
    await t.app.meetings!.translationIdle();
    // One line a batch, the lines before it as context (up to the cap): the third batch has two lines of context.
    const bodies = turns(t).map((x) => sentBody(x.input));
    const third = bodies.find((b) => b.context.length === 2)!;
    expect(third.lines).toHaveLength(1);
    const [c0, c1] = third.context as [{ id: string; text: string }, { id: string; text: string }];
    const row = third.lines[0]!.id;
    const line = (x: { id: string; text: string }) => {
      const [seq, index] = x.id.split(".").map(Number) as [number, number];
      return { seq, index, text: x.text, released: true, lang: "ko" as const };
    };
    // That row's fingerprint as stored before #297: the masked words, no split.
    const legacy = batchFp("ko", "en", [...third.context, ...third.lines].map(line));
    const [seq, index] = row.split(".").map(Number) as [number, number];
    expect(
      t.db.$client
        .prepare(
          "update meeting_translations set source_fp = ? where meeting_id = ? and seq = ? and line_index = ?",
        )
        .run(legacy, id, seq, index).changes,
    ).toBe(1);
    const kept = rows(t, id).find((r) => `${r.seq}.${r.line_index}` === row)!.text!;
    expect(kept).toMatch(new RegExp(`^LEG297-${row.replace(".", "\\.")}-`));
    expect(JSON.stringify(await t.transcript(id))).toContain(kept);
    const before = turns(t).length;
    // A value only one split makes: c1 translated with c0 alone as its context — c1's own batch (its row is judged on
    // it), and a split the legacy row's batch never had (c1 was its context, not a line it translated).
    const value = `${c0.text.slice(-1)}"}],"lines":[{"id":"${c1.id}"`;
    expect(
      turns(t)
        .filter((x) => x.input.includes(value))
        .map((x) => sentBody(x.input).lines[0]!.id),
    ).toEqual([c1.id]);
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    // c1's own translation went (its turn held the value); the legacy row's turn never did: still valid — kept as it
    // was, shown, and not sent again.
    const stored = JSON.stringify(rows(t, id));
    expect(stored).not.toContain(`LEG297-${c1.id}-`);
    expect(stored).toContain(kept);
    expect(JSON.stringify(await t.transcript(id))).toContain(kept);
    expect(
      turns(t)
        .slice(before)
        .filter((x) => sentBody(x.input).lines.some((l) => l.id === row)),
    ).toEqual([]);
  });
});

describe("a piece's segments: a new write and the re-mask store the same (PR #346 r5 — the sweep, list (나))", () => {
  it("a value only the structure between two segments holds: no segments — a stored piece re-masked and a piece written now alike, never refused", async () => {
    const t = await app({});
    const m = await create(t, {});
    const id = m.conversation.id;
    const segsOf = () =>
      (
        t.db.$client
          .prepare("select seq, segments from meeting_pieces where meeting_id = ? order by seq")
          .all(id) as {
          seq: number;
          segments: string | null;
        }[]
      ).map((r) => [r.seq, r.segments] as const);
    const count = (x: string | null) => (JSON.parse(x ?? "[]") as unknown[]).length;
    // Two pieces: the second holds the first one's tail and its own words — two segments.
    await upload(t, m, [1, 2]);
    const two = segsOf().find(([, x]) => count(x) === 2);
    expect(two).toBeDefined();
    // Between the two segments: no segment's words hold it — not even each touched one's words masked.
    const at = two![1]!.indexOf("},{");
    const between = two![1]!.slice(at, at + '},{"start":'.length);
    expect(between).toBe('},{"start":');
    register(between);
    await t.app.storedRescrub!.idle();
    // The stored piece: the column's replacement (secrets/serialized.ts `replacementOf`), no segments; the piece of one
    // segment as it was.
    const remasked = segsOf();
    expect(remasked.find(([seq]) => seq === two![0])![1]).toBe("[]");
    expect(remasked.filter(([seq]) => seq !== two![0]).every(([, x]) => count(x) === 1)).toBe(true);
    // A piece written now (its words and the next one's head — two segments): the same, never refused.
    await upload(t, m, [3]);
    const fresh = segsOf().filter(([seq]) => !remasked.some(([s]) => s === seq));
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.map(([, x]) => x)).toEqual(fresh.map(() => "[]"));
  });
});

describe("a segment's words put together before its replacement is decided (PR #346 r6)", () => {
  // Every piece's words begin alike: a value at that start is in each segment's words, nowhere else.
  const SAME = (tag: string) => `공통297 ${tag} ${"가".repeat(140)}`;
  const TEXTS_SAME = Object.fromEntries(
    [100, 101, 200, 201, 300, 301, 400, 401].map((v) => [v, SAME(String(v))]),
  ) as Record<number, string>;
  const wordsOf = (
    t: { db: { $client: { prepare(q: string): { all(id: string): unknown[] } } } },
    id: string,
  ) =>
    (
      t.db.$client
        .prepare("select seq, segments from meeting_pieces where meeting_id = ? order by seq")
        .all(id) as {
        seq: number;
        segments: string | null;
      }[]
    ).map((r) => [r.seq, (JSON.parse(r.segments ?? "[]") as { text: string }[]).map((x) => x.text)] as const);

  it("a value only empty words hold: no segment written now is masked (the re-mask of the whole words masks none either)", async () => {
    const t = await app({ texts: TEXTS_SAME });
    const m = await create(t, {});
    await upload(t, m, [1, 2]);
    register('"text":"",');
    await t.app.storedRescrub!.idle();
    await upload(t, m, [3, 4]);
    const words = wordsOf(t, m.conversation.id);
    expect(words.length).toBeGreaterThanOrEqual(4);
    for (const [, texts] of words)
      for (const x of texts) {
        expect(x.startsWith("공통297")).toBe(true);
        expect(x).not.toContain(KNOWN_PLACEHOLDER);
      }
  });

  it("a value at a segment's words' start: the segment the mask alone — words held back are never added after it", async () => {
    const t = await app({ texts: TEXTS_SAME });
    const m = await create(t, {});
    await upload(t, m, [1, 2]);
    register('"text":"공통297');
    await t.app.storedRescrub!.idle();
    // Piece 3 written now; piece 2's held words come with it, piece 3's with piece 4.
    await upload(t, m, [3, 4]);
    const words = wordsOf(t, m.conversation.id);
    expect(words.length).toBeGreaterThanOrEqual(4);
    for (const [, texts] of words) for (const x of texts) expect(x).toBe(KNOWN_PLACEHOLDER);
  });
});

describe("a speaker's words that begin with the mask's own text are kept whole (PR #346 r7, C8)", () => {
  // Nothing registered: words that begin with `[숨김]`, the rest held back at the hold's boundary (128) or either side.
  for (const n of [127, 128, 129])
    it(`${n} characters after it: every segment stored with all its words`, async () => {
      const words = `${KNOWN_PLACEHOLDER}${"가".repeat(n)}`;
      const t = await app({ texts: Object.fromEntries([100, 101, 200, 201].map((v) => [v, words])) });
      const m = await create(t, {});
      const id = m.conversation.id;
      await upload(t, m, [1, 2]);
      expect((await t.finish(m, 2)).statusCode).toBe(200);
      await t.settle(id);
      const stored = (
        t.db.$client
          .prepare("select segments from meeting_pieces where meeting_id = ? order by seq")
          .all(id) as {
          segments: string | null;
        }[]
      ).flatMap((r) => (JSON.parse(r.segments ?? "[]") as { text: string }[]).map((x) => x.text));
      expect(stored.length).toBeGreaterThanOrEqual(3);
      for (const x of stored) expect(x).toBe(words);
    });
});
