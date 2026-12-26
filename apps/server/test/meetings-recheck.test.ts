import fs from "node:fs";
import path from "node:path";
import { AUDIO_SKILL } from "@agentlee/shared";
import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioRunner, SpeakerTurn } from "../src/audio/runner.js";
import { meetingPieces } from "../src/db/schema.js";
import { RATE, readWavPcm } from "../src/meetings/pcm.js";
import { restOf, speechInput, withVoices } from "../src/meetings/provisional.js";
import { closers, scripted, start, WEBM_HEAD } from "./helpers/meeting-app.js";
import { cat, mix, noise, s16, silence, syllables } from "./helpers/synthetic-sound.js";

/**
 * #465 — the second look at a confirmed unit: sound after what the speech check sends is given to the speaker model
 * (here a fake that answers what the test says), and the unit is sent up to the last voice that stands out. Synthetic
 * sound only, never played; the service runs its own default speech check (`speech: "production"`).
 */
vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

type Answer = Awaited<ReturnType<AudioRunner["diarize"]>>;
type Look = (secs: number, signal: AbortSignal | undefined, wav: string) => Answer | Promise<Answer>;
type App = Awaited<ReturnType<typeof start>>;
const secs = (b: Buffer) => b.length / 2 / RATE;
const tenth = (x: number) => Math.round(x * 10) / 10;
const pieceOf = (x: Float64Array) => Buffer.concat([WEBM_HEAD, s16(x)]);
const voices = (...t: [number, number][]): Answer => ({
  ok: true,
  turns: t.map(([start, end]): SpeakerTurn => ({ speaker: 0, start, end })),
});

/** `look` answers the second look (`check.wav`) only; the speakers' own step hears nobody. */
function rig(look: Look) {
  const sent: Buffer[] = [];
  /** Whether the look's copy was still there when Whisper was called. */
  const beside: boolean[] = [];
  const looks: { secs: number; threshold: number; minDuration: number | undefined; mode: number }[] = [];
  const { runner } = scripted();
  const fake: AudioRunner = {
    ...runner,
    async transcribe(job) {
      beside.push(fs.existsSync(path.join(path.dirname(job.wav), "check.wav")));
      sent.push(readWavPcm(job.wav)!);
      return { ok: true, segments: [{ start: 0, end: 1, text: "말했어요." }] };
    },
    async diarize(job, signal) {
      if (path.basename(job.wav) !== "check.wav") return voices();
      const n = secs(readWavPcm(job.wav)!);
      const mode = fs.statSync(job.wav).mode & 0o777;
      looks.push({ secs: tenth(n), threshold: job.threshold, minDuration: job.minDuration, mode });
      return look(n, signal, job.wav);
    },
  };
  return { runner: fake, sent, beside, looks };
}

const FAILS: [string, Look][] = [
  ["a failed answer", () => ({ ok: false, code: "audio_failed" })],
  [
    "an exception",
    () => {
      throw new Error("boom");
    },
  ],
];
/** The model hears a voice all through a sound that has none. */
const WRONG: [string, Look] = ["a voice heard in the noise", (n) => voices([0, n])];
/** A voice almost to the unit's end, at most to 21 s. */
const HEARD: Look = (n) => voices([0.2, Math.min(21, n - 0.6)]);

const rows = (t: App, id: string) =>
  t.db
    .select()
    .from(meetingPieces)
    .where(eq(meetingPieces.meetingId, id))
    .orderBy(asc(meetingPieces.seq))
    .all()
    .map((r) => [r.status, r.errorCode, r.offsetMs, r.durationMs, r.unitStartMs, r.cutMs]);
const said = async (t: App, id: string) => (await t.segments(id)).map((s) => [s.text, s.startMs, s.endMs]);

/** 30 s of a room at `bed` dBFS; `x` from its start, `tail` from 27.4 s; the piece is cut in a dip at 27.1 s. */
const piece30 = (bed: number, x: Float64Array, tail: Float64Array, seed = 1) =>
  cat(mix(noise(27_000, bed, seed), x), silence(400), mix(noise(2600, bed, seed + 1), tail));
const none = silence(0);
/** Long syllables: a voice's loudest part lasts. */
const talk = (lenMs: number, db: number) => syllables(lenMs, db, { syllableMs: 240, periodMs: 400 });
/** Speech the check misses: faint in a quiet room, and 10 dB over a steady noise. */
const MISSED: [string, () => Float64Array][] = [
  ["−60 dBFS in a quiet room", () => piece30(-78, talk(26_000, -60), talk(2300, -60))],
  ["10 dB over a steady noise", () => piece30(-40, talk(26_000, -30), talk(2300, -30))],
];

describe("#465 what of a unit is looked at again, and what a heard voice adds", () => {
  const room = (lenMs: number, seed = 3) => noise(lenMs, -75, seed);

  it("restOf: silence and a quiet room are not looked at; the part already sent is silenced, the rest as it was", () => {
    expect(restOf(s16(silence(5000)), 0)).toBeUndefined();
    expect(restOf(s16(noise(30_000, -70)), 0)).toBeUndefined();
    const unit = s16(cat(talk(3000, -20), talk(3000, -50)));
    const rest = restOf(unit, 3 * RATE)!;
    expect(rest.length).toBe(unit.length);
    expect(rest.subarray(0, 3 * RATE * 2).every((b) => b === 0)).toBe(true);
    expect(rest.subarray(3 * RATE * 2).equals(unit.subarray(3 * RATE * 2))).toBe(true);
    // Heard only in the part already sent, or for less than 0.1 s after it: nothing to ask.
    expect(restOf(s16(cat(talk(3000, -20), room(3000))), 3 * RATE)).toBeUndefined();
    expect(restOf(s16(cat(silence(3000), noise(80, -40), silence(1000))), 3 * RATE)).toBeUndefined();
    expect(restOf(s16(cat(silence(3000), noise(100, -40), silence(1000))), 3 * RATE)).toBeDefined();
    // At the unit's very end the last frame is a short one: its own length counts.
    expect(restOf(s16(cat(silence(3000), noise(99, -40))), 3 * RATE)).toBeUndefined();
    expect(restOf(s16(cat(silence(3000), noise(100, -40))), 3 * RATE)).toBeDefined();
  });

  it("withVoices: up to the last voice that stands out and 0.5 s, inside the unit, never less than what is sent anyway", () => {
    const unit = s16(mix(room(10_000), cat(silence(4000), talk(4000, -50))));
    const at = (sure: number, ...v: [number, number][]) =>
      withVoices(
        unit,
        sure * RATE,
        v.map(([start, end]) => ({ start, end })),
      ) / RATE;
    expect(at(0)).toBe(0);
    expect(at(0, [4, 8])).toBe(8.5);
    expect(at(0, [4, 5], [6, 7])).toBe(7.5);
    expect(at(0, [6, 7], [4, 5])).toBe(7.5);
    expect(at(0, [4, 9.8])).toBe(10);
    expect(at(6.5, [4, 5])).toBe(6.5);
    // As loud as its surroundings (the room alone): not counted, whatever else was heard.
    expect(at(0, [0.5, 3.5])).toBe(0);
    expect(at(0, [4, 5], [8.5, 9.5])).toBe(5.5);
    // Standing out only in the part sent anyway: that is no voice after it.
    expect(at(8.5, [4, 9.8])).toBe(8.5);
    // To the unit's end is an answer; past it is none, whatever else is in it.
    expect(at(2, [4, 10])).toBe(10);
    expect(at(2, [4, 1000])).toBe(2);
    expect(at(2, [4, 5], [6, 10.1])).toBe(2);
  });

  it("withVoices: 0.08 s in a row over the surroundings is enough, shorter clicks are not", () => {
    const burst = (lenMs: number) => s16(mix(room(5000), cat(silence(2000), noise(lenMs, -40, 9))));
    const keep = (b: Buffer) => withVoices(b, 0, [{ start: 1, end: 3 }]) / RATE;
    expect(keep(burst(80))).toBe(3.5);
    expect(keep(burst(60))).toBe(0);
  });
});

describe("#465 through the service", () => {
  for (const [name, sound] of MISSED)
    it(`C1: ${name}, which the check misses: sent up to 0.5 s after the last voice — piece, carried unit, last tail; times from the unit's start`, async () => {
      const x = sound();
      const pcm = s16(x);
      expect(speechInput(pcm.subarray(0, 27_100 * 32))).toBeUndefined();
      expect(speechInput(pcm.subarray(27_100 * 32))).toBeUndefined();
      const r = rig(HEARD);
      const t = await start({ speech: "production", runner: r.runner });
      const m = await t.create();
      const id = m.conversation.id;
      await t.upload(m, 1, pieceOf(x));
      await t.idle();
      await t.upload(m, 2, pieceOf(x));
      await t.idle();
      await t.finish(m, 2);
      await t.idle();
      const asked = { threshold: 0.3, minDuration: 0.1, mode: 0o600 };
      expect(r.looks).toEqual([27.1, 30, 2.9].map((n) => ({ secs: n, ...asked })));
      expect(r.sent.map((b) => tenth(secs(b)))).toEqual([21.5, 21.5, 2.8]);
      expect(r.beside).toEqual([false, false, false]);
      // The unit's own sound from its start, not the copy the model was given.
      const carried = Buffer.concat([pcm.subarray(27_100 * 32), pcm]);
      for (const [i, unit] of [pcm, carried, pcm.subarray(27_100 * 32)].entries())
        expect(r.sent[i]!.equals(unit.subarray(0, r.sent[i]!.length))).toBe(true);
      expect(await said(t, id)).toEqual([
        ["말했어요.", 0, 1000],
        ["말했어요.", 27_100, 28_100],
        ["말했어요.", 57_100, 58_100],
      ]);
      expect(rows(t, id)).toEqual([
        ["done", null, 0, 30_000, 0, 27_100],
        ["done", null, 30_000, 30_000, 27_100, null],
      ]);
    });

  it("C2: loud speech, a pause, then a far speaker at −55 dBFS: sent to the far speaker's end; never less than without the look", async () => {
    const x = mix(noise(25_000, -75, 5), cat(talk(8000, -20), silence(1000), talk(16_000, -55)));
    const own = speechInput(s16(x))!.input;
    expect(secs(own)).toBeLessThan(9);
    for (const [heard, want] of [
      [voices([9, 24.8]), 25],
      [voices([9, 15]), 15.5],
      [voices([0, 3]), secs(own)],
      [voices(), secs(own)],
    ] as const) {
      const r = rig(() => heard);
      const t = await start({ speech: "production", runner: r.runner });
      const m = await t.create();
      await t.finish(m, 1);
      await t.upload(m, 1, pieceOf(x));
      await t.idle();
      expect(r.looks).toHaveLength(1);
      expect(r.sent.map(secs)).toEqual([want]);
      await t.app.close();
      closers.pop();
    }
  });

  for (const [name, look] of [["no voice", () => voices()] as [string, Look], WRONG, ...FAILS])
    it(`C3: steady noise and ${name}: nothing sent, each piece done with its place, length and cut — piece, carried unit, last tail`, async () => {
      for (const db of [-55, -45, -35]) {
        const r = rig(look);
        const t = await start({ speech: "production", runner: r.runner });
        const m = await t.create();
        const id = m.conversation.id;
        await t.upload(m, 1, pieceOf(piece30(db, none, none, 1)));
        await t.idle();
        await t.upload(m, 2, pieceOf(piece30(db, none, none, 3)));
        await t.idle();
        await t.finish(m, 2);
        await t.idle();
        expect(r.looks.map((x) => x.secs)).toEqual([27.1, 30, 2.9]);
        expect(r.sent, `${db} dBFS`).toEqual([]);
        expect(await said(t, id)).toEqual([]);
        expect(rows(t, id)).toEqual([
          ["done", null, 0, 30_000, 0, 27_100],
          ["done", null, 30_000, 30_000, 27_100, null],
        ]);
        expect(await t.view(id)).toMatchObject({
          errorCode: null,
          recordedSeconds: 60,
          transcribedUntilMs: 60_000,
        });
        await t.app.close();
        closers.pop();
      }
    });

  for (const [name, look] of [WRONG, ...FAILS])
    it(`C4: speech, then steady noise, and ${name}: the sound sent, the sentence, its times and the lengths are those of a run without the look`, async () => {
      const r = rig(look);
      const t = await start({ speech: "production", runner: r.runner });
      const m = await t.create();
      const id = m.conversation.id;
      const x = piece30(-45, talk(8000, -20), none);
      const own = speechInput(s16(x).subarray(0, 27_100 * 32))!.input;
      await t.upload(m, 1, pieceOf(x));
      await t.idle();
      await t.finish(m, 1);
      await t.idle();
      expect(r.looks.map((l) => l.secs)).toEqual([27.1, 2.9]);
      expect(r.sent).toHaveLength(1);
      expect(r.sent[0]!.equals(own)).toBe(true);
      expect(await said(t, id)).toEqual([["말했어요.", 0, 1000]]);
      expect(rows(t, id)).toEqual([["done", null, 0, 30_000, 0, null]]);
      expect(await t.view(id)).toMatchObject({ errorCode: null, transcribedUntilMs: 30_000 });
    });

  it("C4: the look's file cannot be removed: its answer is not used, the meeting goes on, the step's folder is removed", async () => {
    const r = rig((n, _signal, wav) => {
      // A folder in its place: the plain removal refuses it.
      fs.rmSync(wav);
      fs.mkdirSync(wav);
      return HEARD(n, undefined, wav);
    });
    const t = await start({ speech: "production", runner: r.runner });
    const m = await t.create();
    const x = mix(noise(27_000, -45, 1), cat(talk(8000, -20), silence(4000), talk(14_000, -35)));
    const own = speechInput(s16(x))!.input;
    expect(secs(own)).toBeLessThan(9);
    await t.finish(m, 1);
    await t.upload(m, 1, pieceOf(x));
    await t.idle();
    expect(r.looks).toHaveLength(1);
    expect(r.sent.map(secs)).toEqual([secs(own)]);
    expect(rows(t, m.conversation.id)).toEqual([["done", null, 0, 27_000, 0, null]]);
    expect(scratch(t)).toEqual([]);
  });

  const scratch = (t: App) => {
    const dir = path.join(t.dataDir, "meeting-scratch");
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };

  /**
   * Piece 1 said and stored; then the look held open, over speech it hears: in piece 2's unit (`piece`) or in piece
   * 1's last tail (`flush`).
   */
  async function during(way: "piece" | "flush", stepTimeoutMs?: number) {
    let seen!: () => void;
    const started = new Promise<void>((r) => (seen = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let on = false;
    const r = rig(async (n, signal, wav) => {
      if (!on) return HEARD(n, signal, wav);
      seen();
      const aborted = new Promise<void>((res) =>
        signal?.addEventListener("abort", () => res(), { once: true }),
      );
      await Promise.race([held, aborted]);
      return HEARD(n, signal, wav);
    });
    const t = await start({
      speech: "production",
      runner: r.runner,
      ...(stepTimeoutMs ? { limits: { stepTimeoutMs } } : {}),
    });
    const m = await t.create();
    const x = pieceOf(MISSED[1]![1]());
    await t.upload(m, 1, x);
    await t.idle();
    expect(r.sent).toHaveLength(1);
    on = true;
    if (way === "piece") await t.upload(m, 2, x);
    else await t.finish(m, 1);
    await started;
    return { t, r, release, id: m.conversation.id };
  }

  for (const way of ["piece", "flush"] as const) {
    it(`the held look, let go, is answered and the unit sent (${way}) — what the cases below stop`, async () => {
      const { t, r, release } = await during(way);
      release();
      await t.idle();
      expect(r.sent).toHaveLength(2);
    });

    for (const [how, code] of [
      ["stop", null],
      ["delete", null],
      ["switch", "meeting_switched_off"],
      ["permission", "meeting_not_allowed"],
    ] as const)
      it(`C4: ${how} during the look (${way}): nothing transcribed, no new sentence, no step folder`, async () => {
        const { t, r, id, release } = await during(way);
        const allow = async (skills: string[]) => {
          const url = `/api/admin/users/${t.f.users.owner.id}/skills`;
          expect((await t.api(t.f.cookies.admin, "PUT", url, { skills })).statusCode).toBe(200);
        };
        if (how === "stop") await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {});
        else if (how === "delete") await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
        else if (how === "switch") t.app.meetings!.setEnabled(false);
        else await allow(["python-scratchpad"]);
        release();
        await t.idle();
        expect(r.sent).toHaveLength(1);
        expect(scratch(t)).toEqual([]);
        if (how === "delete") return expect(rows(t, id)).toEqual([]);
        if (how === "switch") t.app.meetings!.setEnabled(true);
        // Allowed again: the meeting stays stopped, its first sentence kept.
        if (how === "permission") await allow(["python-scratchpad", AUDIO_SKILL]);
        await t.idle();
        const v = t.app.meetings!.view(id)!;
        expect(v.status).toBe("stopped");
        if (code) expect(v.errorCode).toBe(code);
        expect(r.sent).toHaveLength(1);
        expect(await said(t, id)).toEqual([["말했어요.", 0, 1000]]);
      });

    it(`C4: the step's time runs out during the look (${way}): the meeting stopped as for any hung step, its sentences kept`, async () => {
      const { t, r, id } = await during(way, 3000);
      await vi.waitFor(async () => expect((await t.view(id)).status).toBe("stopped"), { timeout: 15_000 });
      expect((await t.view(id)).errorCode).toBe("meeting_stt_failed");
      expect(r.sent).toHaveLength(1);
      expect(await said(t, id)).toEqual([["말했어요.", 0, 1000]]);
    });
  }
});
