import path from "node:path";
import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioRunner, Segment } from "../src/audio/runner.js";
import { createTestDb } from "../src/db/client.js";
import { meetingPieces } from "../src/db/schema.js";
import { RATE, readWavPcm } from "../src/meetings/pcm.js";
import { LiveTail, speechIn, speechInput } from "../src/meetings/provisional.js";
import { closers, scripted, start, tmp, WEBM_HEAD } from "./helpers/meeting-app.js";
import { cat, mix, noise, s16, silence, syllables } from "./helpers/synthetic-sound.js";

vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/**
 * #282 — the confirmed units' speech check: a unit (a piece's, a carried one, the last tail, a last piece to its end)
 * goes to Whisper only with speech in it, up to 0.5 s after its last speech — the provisional path's one check
 * (`speechInput`, `speechIn` and its constants). Synthetic sound only (never a recording, never played); the service
 * runs with its own default check (`speech: "production"`) and a runner that never runs a program: "ffmpeg" hands back
 * a piece's samples, "Whisper" records the sound it was sent.
 */

/**
 * 30 s of a bed (digital silence or a −70 dBFS room) with white noise of 0.3, 0.5, 1, 2 and 5 s at `db` — and its last
 * 2.8 s noise too: the cut falls on the bed just before (27.1 s), so the last tail holds noise as well.
 */
function noisy(ground: "silence" | "room", db: number, seed: number): Float64Array {
  const bed = (lenMs: number, k: number) =>
    ground === "silence" ? silence(lenMs) : noise(lenMs, -70, seed * 100 + k);
  return cat(
    bed(1000, 1),
    noise(300, db, seed + 1),
    bed(1000, 2),
    noise(500, db, seed + 2),
    bed(1000, 3),
    noise(1000, db, seed + 3),
    bed(1000, 4),
    noise(2000, db, seed + 4),
    bed(1000, 5),
    noise(5000, db, seed + 5),
    bed(13_400, 6),
    noise(2800, db, seed + 6),
  );
}

/** Speech for 26 s, then 4 s of silence: its cut (27.1 s) leaves a silent tail. */
const SPOKEN = () => cat(syllables(26_000, -30), silence(4000));

const pieceOf = (x: Float64Array) => Buffer.concat([WEBM_HEAD, s16(x)]);
const seconds = (pcm: Buffer) => pcm.length / 2 / RATE;

/** The runner: "Whisper" records every sound it was sent and answers `answer(its seconds, the call's number)`. */
function recorder(
  answer: (secs: number, call: number) => Segment[] = () => [{ start: 0, end: 1, text: "말했어요." }],
) {
  const { runner } = scripted();
  const sent: Buffer[] = [];
  const fake: AudioRunner = {
    ...runner,
    async transcribe(job) {
      const pcm = readWavPcm(job.wav)!;
      sent.push(pcm);
      return { ok: true, segments: answer(seconds(pcm), sent.length) };
    },
    async diarize() {
      return { ok: true, turns: [] };
    },
  };
  return { runner: fake, sent };
}

type App = Awaited<ReturnType<typeof start>>;
/** A meeting's pieces as stored: their state, place and length, their cut. */
const rows = (t: App, id: string) =>
  t.db
    .select()
    .from(meetingPieces)
    .where(eq(meetingPieces.meetingId, id))
    .orderBy(asc(meetingPieces.seq))
    .all()
    .map((r) => ({
      seq: r.seq,
      status: r.status,
      errorCode: r.errorCode,
      offsetMs: r.offsetMs,
      durationMs: r.durationMs,
      unitStartMs: r.unitStartMs,
      cutMs: r.cutMs,
    }));

describe("#282 the speech check of a complete unit (speechInput, the production check)", () => {
  it("C1: nothing to send — (silence | a quiet room) × noise of 0.3–5 s × −55/−45/−35 dBFS, tails of 1–5 s alone, noise starting after silence or stopping into it, whole 30 s pieces", () => {
    for (const ground of ["silence", "room"] as const)
      for (const len of [300, 500, 1000, 2000, 5000])
        for (const db of [-55, -45, -35]) {
          const bed = (n: number, seed: number) => (ground === "silence" ? silence(n) : noise(n, -70, seed));
          const unit = s16(cat(bed(1000, len + 1), noise(len, db, len + db), bed(1000, len + 2)));
          expect(speechInput(unit), `${ground} ${len} ms ${db} dBFS`).toBeUndefined();
        }
    for (const len of [1000, 2000, 3000, 5000]) {
      expect(speechInput(s16(silence(len))), `${len} ms silence`).toBeUndefined();
      for (const db of [-55, -45, -35])
        expect(speechInput(s16(noise(len, db, len + db))), `${len} ms ${db} dBFS`).toBeUndefined();
    }
    for (const db of [-55, -45, -35]) {
      expect(speechInput(s16(cat(silence(1000), noise(2000, db, 7))))).toBeUndefined();
      expect(speechInput(s16(cat(noise(2000, db, 10), silence(1000))))).toBeUndefined();
      expect(speechInput(s16(noise(30_000, db, 20 - db))), `30 s ${db} dBFS`).toBeUndefined();
      for (const ground of ["silence", "room"] as const)
        expect(speechInput(s16(noisy(ground, db, 1))), `30 s piece ${ground} ${db} dBFS`).toBeUndefined();
    }
    expect(speechInput(s16(silence(30_000)))).toBeUndefined();
  });

  it("C2: speech is sent — syllables at −45 dBFS over a quiet room, speech over −35 dBFS noise, a short last word inside the input", () => {
    const quiet = s16(mix(syllables(3000, -45), noise(3000, -70, 4)));
    expect(speechInput(quiet)?.input.length).toBe(quiet.length);
    const loud = s16(mix(syllables(3000, -20), noise(3000, -35, 5)));
    expect(speechInput(loud)?.input.length).toBe(loud.length);
    // Speech, a second of silence, one short syllable, a little silence: the syllable is inside the input.
    const last = s16(
      cat(
        syllables(2000, -30),
        silence(1000),
        syllables(150, -38, { syllableMs: 150, periodMs: 150 }),
        silence(200),
      ),
    );
    const said = speechInput(last)!;
    expect(said.speech.lastVoiced / RATE).toBeGreaterThan(3.0);
    expect(said.input.length).toBe(last.length);
  });

  it("C3: the silence past 0.5 s after the last speech is not sent, cut from the end only; sound running to the unit's end is sent whole; a provisional call of the same sound sends the same", () => {
    const sp = s16(cat(syllables(2000, -30), silence(3000)));
    const said = speechInput(sp)!;
    expect(seconds(said.input)).toBeGreaterThan(2.3);
    expect(seconds(said.input)).toBeLessThanOrEqual(2.0 + 0.5 + 0.02);
    expect(said.input.equals(sp.subarray(0, said.input.length))).toBe(true);
    // A complete unit waits for nothing: speech stopped mid-syllable at its end (a recording ended mid-word) is whole.
    const cutOff = s16(syllables(2800, -30));
    expect(speechInput(cutOff)?.input.length).toBe(cutOff.length);
    // One rule for both paths (D1): the provisional plan of the same sound sends the same input.
    const tail = new LiveTail();
    expect(tail.frame(1, 0, 0, sp, 0).ok).toBe(true);
    expect(tail.plan()!.pcm.equals(said.input)).toBe(true);
  });

  it("not sent, as on the provisional path: a lone short syllable in an otherwise silent unit (one “네”)", () => {
    const one = s16(cat(silence(300), syllables(250, -30, { syllableMs: 250, periodMs: 250 }), silence(550)));
    expect(speechIn(one).voicedMs).toBeGreaterThan(0);
    expect(speechInput(one)).toBeUndefined();
  });
});

describe("#282 through the service (its own default check, a recording fake runner)", () => {
  it("C1: silence or noise at each level in a piece's unit, a carried unit and the last tail — no call; the pieces done with no sentence, their place, length and cut as computed", async () => {
    for (const ground of ["silence", "room"] as const)
      for (const db of [-55, -45, -35]) {
        const rec = recorder();
        const t = await start({ speech: "production", runner: rec.runner });
        const m = await t.create();
        const id = m.conversation.id;
        await t.upload(m, 1, pieceOf(noisy(ground, db, 1)));
        await t.idle();
        await t.upload(m, 2, pieceOf(noisy(ground, db, 50)));
        await t.idle();
        // Both cut at the bed before their last noise: piece 2's unit is piece 1's tail and piece 2 up to its cut.
        expect(rows(t, id).map((r) => [r.unitStartMs, r.cutMs])).toEqual([
          [0, 27_100],
          [27_100, 27_100],
        ]);
        expect((await t.finish(m, 2)).statusCode).toBe(200);
        await t.idle();
        expect(rec.sent, `${ground} ${db} dBFS`).toEqual([]);
        expect(rows(t, id)).toEqual([
          {
            seq: 1,
            status: "done",
            errorCode: null,
            offsetMs: 0,
            durationMs: 30_000,
            unitStartMs: 0,
            cutMs: 27_100,
          },
          {
            seq: 2,
            status: "done",
            errorCode: null,
            offsetMs: 30_000,
            durationMs: 30_000,
            unitStartMs: 27_100,
            cutMs: null,
          },
        ]);
        const v = await t.view(id);
        // The recording ended as it should (its minutes may be under way or done meanwhile).
        expect(["finalizing", "ended"]).toContain(v.status);
        expect(v).toMatchObject({
          errorCode: null,
          recordedSeconds: 60,
          transcribedUntilMs: 60_000,
          pieces: { received: 2, done: 2, failed: 0, missing: 0, pending: 0 },
        });
        expect((await t.transcript(id)).pieces.map((p) => p.segments)).toEqual([[], []]);
        await t.app.close();
        closers.pop();
      }
  });

  it("C1: the place, length and cut are those of a run that calls Whisper (the check only decides the call)", async () => {
    const run = async (o: { speech?: "production" }) => {
      const rec = recorder();
      const t = await start({ ...o, runner: rec.runner });
      const m = await t.create();
      await t.upload(m, 1, pieceOf(noisy("room", -35, 1)));
      await t.idle();
      await t.upload(m, 2, pieceOf(noisy("room", -35, 50)));
      await t.idle();
      await t.finish(m, 2);
      await t.idle();
      const v = await t.view(m.conversation.id);
      return {
        calls: rec.sent.length,
        rows: rows(t, m.conversation.id),
        view: [v.errorCode, v.recordedSeconds, v.transcribedUntilMs, v.pieces],
      };
    };
    const checked = await run({ speech: "production" });
    // The scripted stand-in (`WHOLE_UNIT`): every unit sent whole — piece 1's, the carried one, the last tail.
    const called = await run({});
    expect([checked.calls, called.calls]).toEqual([0, 3]);
    expect(checked.rows).toEqual(called.rows);
    expect(checked.view).toEqual(called.view);
  });

  it("C1: a last piece transcribed to its end (회의 종료 before it came) with no speech — no call", async () => {
    const rec = recorder();
    const t = await start({ speech: "production", runner: rec.runner });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, pieceOf(noisy("room", -35, 7)));
    await t.idle();
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    await t.upload(m, 2, pieceOf(noisy("silence", -45, 8)));
    await t.idle();
    expect(rec.sent).toEqual([]);
    expect(rows(t, id).map((r) => [r.seq, r.status, r.unitStartMs, r.cutMs])).toEqual([
      [1, "done", 0, 27_100],
      [2, "done", 27_100, null],
    ]);
    const v = await t.view(id);
    expect(["finalizing", "ended"]).toContain(v.status);
    expect(v).toMatchObject({ errorCode: null, recordedSeconds: 60, transcribedUntilMs: 60_000 });
  });

  it("C1: a silent last tail — no call; its piece keeps the sentences it had and its cut is cleared", async () => {
    const rec = recorder(() => [
      { start: 0.5, end: 1.5, text: "회의를 시작할게요." },
      { start: 20, end: 25.5, text: "다음 안건으로 넘어가요." },
    ]);
    const t = await start({ speech: "production", runner: rec.runner });
    const m = await t.create();
    const id = m.conversation.id;
    await t.upload(m, 1, pieceOf(SPOKEN()));
    await t.idle();
    expect(rec.sent).toHaveLength(1);
    const before = (await t.segments(id)).map((s) => [s.text, s.startMs, s.endMs]);
    expect(before).toEqual([
      ["회의를 시작할게요.", 500, 1500],
      ["다음 안건으로 넘어가요.", 20_000, 25_500],
    ]);
    expect(rows(t, id)[0]!.cutMs).toBe(27_100);
    expect((await t.finish(m, 1)).statusCode).toBe(200);
    await t.idle();
    // The tail after the cut (27.1–30 s) is silence: nothing sent, the words as they were, the cut cleared.
    expect(rec.sent).toHaveLength(1);
    expect((await t.segments(id)).map((s) => [s.text, s.startMs, s.endMs])).toEqual(before);
    expect(rows(t, id).map((r) => [r.status, r.errorCode, r.cutMs, r.durationMs])).toEqual([
      ["done", null, null, 30_000],
    ]);
    const v = await t.view(id);
    expect(["finalizing", "ended"]).toContain(v.status);
    expect(v).toMatchObject({ errorCode: null, recordedSeconds: 30, transcribedUntilMs: 30_000 });
  });

  it("C2: speech — one call per unit (quiet syllables, speech over −35 dBFS noise, a short last word); Whisper's sentences stored as they came, a said “감사합니다.” and one starting in the last 0.3 s too", async () => {
    const sounds = [
      mix(syllables(3000, -45), noise(3000, -70, 4)),
      mix(syllables(3000, -20), noise(3000, -35, 5)),
      cat(
        syllables(2000, -30),
        silence(1000),
        syllables(150, -38, { syllableMs: 150, periodMs: 150 }),
        silence(200),
      ),
    ];
    for (const sound of sounds) {
      const rec = recorder((secs) => [
        { start: 0, end: 1.2, text: "오늘 회의를 시작합니다." },
        { start: 1.5, end: 2, text: "감사합니다." },
        { start: secs - 0.2, end: secs, text: "네." },
      ]);
      const t = await start({ speech: "production", runner: rec.runner });
      const m = await t.create();
      // 회의 종료 first: the piece is the last one, transcribed to its end in one unit.
      expect((await t.finish(m, 1)).statusCode).toBe(200);
      await t.upload(m, 1, pieceOf(sound));
      await t.idle();
      expect(rec.sent).toHaveLength(1);
      // Its speech runs to within 0.5 s of its end: the whole of it is sent (the short last word inside).
      expect(rec.sent[0]!.length).toBe(sound.length * 2);
      const sentMs = Math.round(sound.length / 16);
      expect((await t.segments(m.conversation.id)).map((s) => [s.text, s.startMs, s.endMs])).toEqual([
        ["오늘 회의를 시작합니다.", 0, 1200],
        ["감사합니다.", 1500, 2000],
        ["네.", sentMs - 200, sentMs],
      ]);
      await t.app.close();
      closers.pop();
    }
  });

  it("C3: speech then silence — the sound sent ends at most 0.5 s after the last speech, cut from the end only; times from the unit's start (a carried unit too); a segment past the sound sent dropped, one over it cut", async () => {
    const rec = recorder((secs, call) =>
      call === 1
        ? [
            { start: 0.5, end: 1.5, text: "첫 문장" },
            { start: secs - 0.4, end: secs + 3, text: "넘치는 끝" },
            { start: secs + 0.2, end: secs + 1, text: "없는 말" },
          ]
        : [{ start: 3, end: 4, text: "이어진 말" }],
    );
    const t = await start({ speech: "production", runner: rec.runner });
    const m = await t.create();
    const id = m.conversation.id;
    const p1 = s16(SPOKEN());
    // Unit 1: piece 1 up to its cut (27.1 s) — its speech ends at 25.98 s.
    await t.upload(m, 1, Buffer.concat([WEBM_HEAD, p1]));
    await t.idle();
    expect(rec.sent).toHaveLength(1);
    const first = rec.sent[0]!;
    // All of the speech and the 0.5 s kept after its last 20 ms frame that counts (a syllable's faint end may not).
    expect(seconds(first)).toBeGreaterThan(25.98 + 0.4);
    expect(seconds(first)).toBeLessThanOrEqual(25.98 + 0.5 + 0.02);
    expect(first.equals(p1.subarray(0, first.length))).toBe(true);
    const sent1 = Math.round(seconds(first) * 1000);
    // Unit 2 (회의 종료 before piece 2): piece 1's silent tail (2.9 s), then piece 2 — 5 s of speech, 25 s of silence.
    expect((await t.finish(m, 2)).statusCode).toBe(200);
    const p2 = s16(cat(syllables(5000, -30), silence(25_000)));
    await t.upload(m, 2, Buffer.concat([WEBM_HEAD, p2]));
    await t.idle();
    expect(rec.sent).toHaveLength(2);
    const second = rec.sent[1]!;
    const unit2 = Buffer.concat([p1.subarray(27_100 * 32), p2]);
    expect(seconds(second)).toBeGreaterThan(2.9 + 4.98 + 0.4);
    expect(seconds(second)).toBeLessThanOrEqual(2.9 + 4.98 + 0.5 + 0.02);
    expect(second.equals(unit2.subarray(0, second.length))).toBe(true);
    expect((await t.segments(id)).map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      ["첫 문장", 500, 1500],
      ["넘치는 끝", sent1 - 400, sent1],
      // Unit 2 starts at piece 1's cut: Whisper's 3–4 s are the meeting's 30.1–31.1 s.
      ["이어진 말", 30_100, 31_100],
    ]);
    // Its length and place as recorded: the cut sound is still the meeting's time.
    expect(await t.view(id)).toMatchObject({ recordedSeconds: 60, transcribedUntilMs: 60_000 });
  });

  it("C2·C3: a last tail with speech, then more than 0.5 s of silence — one call; the sound sent ends at most 0.5 s after the last speech; times on the meeting's timeline; a segment past the sound sent dropped, one over it cut", async () => {
    const rec = recorder((secs) => [
      { start: 0.4, end: 1.3, text: "마지막 말이에요." },
      { start: secs - 0.3, end: secs + 2, text: "넘치는 끝" },
      { start: secs + 0.3, end: secs + 1, text: "없는 말" },
    ]);
    const t = await start({ speech: "production", runner: rec.runner });
    const m = await t.create();
    const id = m.conversation.id;
    // Silence to 27.4 s (the cut: 27.1 s), 1.2 s of speech — its last syllable ends at 28.48 s — then 1.4 s of silence.
    const p1 = s16(cat(silence(27_400), syllables(1200, -30), silence(1400)));
    await t.upload(m, 1, Buffer.concat([WEBM_HEAD, p1]));
    await t.idle();
    // Its unit (0–27.1 s) is silence: no call.
    expect(rec.sent).toEqual([]);
    expect(rows(t, id)[0]!.cutMs).toBe(27_100);
    // 회의 종료 after it: piece 1 is the last, its tail (27.1–30 s) transcribed on its own — one call.
    expect((await t.finish(m, 1)).statusCode).toBe(200);
    await t.idle();
    expect(rec.sent).toHaveLength(1);
    const sent = rec.sent[0]!;
    const lastSpeech = 0.3 + 1.08;
    expect(seconds(sent)).toBeGreaterThan(lastSpeech + 0.4);
    expect(seconds(sent)).toBeLessThanOrEqual(lastSpeech + 0.5 + 0.02);
    expect(sent.equals(p1.subarray(27_100 * 32, 27_100 * 32 + sent.length))).toBe(true);
    const sentMs = Math.round(seconds(sent) * 1000);
    // On the meeting's timeline from the cut (27.1 s); past the sound sent dropped, over it cut.
    expect((await t.segments(id)).map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      ["마지막 말이에요.", 27_500, 28_400],
      ["넘치는 끝", 27_100 + sentMs - 300, 27_100 + sentMs],
    ]);
    expect(rows(t, id).map((r) => [r.status, r.errorCode, r.cutMs, r.durationMs])).toEqual([
      ["done", null, null, 30_000],
    ]);
    expect(await t.view(id)).toMatchObject({
      errorCode: null,
      recordedSeconds: 30,
      transcribedUntilMs: 30_000,
    });
  });

  it("no state kept: after a restart on the same data the same pieces give the same calls and sound sent (the last process's meeting is stopped, never sent again)", async () => {
    const db = createTestDb();
    const dataDir = path.join(tmp(), "data");
    const pieces = [pieceOf(SPOKEN()), pieceOf(noisy("room", -45, 3))];
    const record = async (t: App) => {
      const m = await t.create();
      for (const [i, p] of pieces.entries()) {
        await t.upload(m, i + 1, p);
        await t.idle();
      }
      return m.conversation.id;
    };
    const a = recorder();
    const t1 = await start({ speech: "production", runner: a.runner, db, dataDir });
    const before = await record(t1);
    // Piece 1's unit sent (cut after its speech); piece 2's unit — its tail of silence and noise — not.
    expect(a.sent).toHaveLength(1);
    await t1.app.close();
    closers.pop();
    const b = recorder();
    const t2 = await start({ speech: "production", runner: b.runner, db, dataDir, family: t1.f });
    await t2.idle();
    const v = await t2.view(before);
    expect([v.status, v.errorCode, b.sent.length]).toEqual(["stopped", "meeting_interrupted", 0]);
    await record(t2);
    expect(b.sent.map((p) => p.length)).toEqual(a.sent.map((p) => p.length));
    expect(b.sent.every((p, i) => p.equals(a.sent[i]!))).toBe(true);
  });
});
