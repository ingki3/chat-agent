import { afterEach, describe, expect, it, vi } from "vitest";
import { releaseGate } from "../src/runtime/fake.js";
import { knownMasks } from "../src/secrets/known.js";
import { closers } from "./helpers/meeting-app.js";
import {
  answerWith,
  app,
  create,
  feed,
  inFlight,
  register,
  rows,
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

describe("a meeting's words as stored and shown (C1, C2)", () => {
  it("segments, the transcript answer and the live stream hold no form", async () => {
    register(...VALUES);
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

describe("translations (C5)", () => {
  it("ⓐ the last masking before a translation is stored makes no other value", async () => {
    register(A, B);
    const t = await app({ hook: { translate: (x) => answerWith(x, { "1.0": `앞 Kc${A}Rd 뒤` }) } });
    const m = await create(t, { targetLang: "en" });
    await feed(t, m, [1, 2]);
    const rs = rows(t, m.conversation.id);
    expect(rs.some((r) => r.text?.includes("앞"))).toBe(true);
    for (const r of rs) if (r.text) expect(holds(r.text)).toBe(false);
  });

  it("ⓑ a value only the sent turn's JSON held, registered after: that batch's translation hidden, sent again masked", async () => {
    const [value, raw] = FORMS[1]!;
    let answers = 0;
    const t = await app({
      texts: { ...TEXTS, 100: `${raw} ${"가".repeat(140)}` },
      hook: { translate: (x) => answerWith(x, { "1.0": `OLD297-${++answers}` }) },
    });
    const m = await create(t, { targetLang: "en" });
    const id = m.conversation.id;
    await feed(t, m, [1, 2]);
    expect(JSON.stringify(rows(t, id))).toContain("OLD297-1");
    const sent = turns(t).find((x) => x.input.includes("1.0"))!.input;
    expect(sent).toContain(value); // the turn as it went held it (not registered then)
    register(value);
    await t.app.storedRescrub!.idle();
    await t.app.meetings!.translationIdle();
    // The first translation is gone (its input held the value), shown nowhere.
    const tr = await t.transcript(id);
    expect(JSON.stringify(tr)).not.toContain("OLD297-1");
    expect(JSON.stringify(rows(t, id))).not.toContain("OLD297-1");
    // Sent again — this time the turn as it goes holds no registered value.
    for (const x of turns(t).slice(1)) expect(holds(x.input)).toBe(false);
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
    for (const x of turns(t).slice(1)) expect(holds(x.input)).toBe(false);
  });
});
