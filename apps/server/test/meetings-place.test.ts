import path from "node:path";
import { AUDIO_SKILL, type CreateMeetingResponse, type MeetingPlace } from "@agentlee/shared";
import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioRunner, SpeakerTurn } from "../src/audio/runner.js";
import { meetingPieces, meetings } from "../src/db/schema.js";
import { RATE, readWavPcm } from "../src/meetings/pcm.js";
import { speechInput, withVoices } from "../src/meetings/provisional.js";
import { closers, scripted, start, WEBM_HEAD } from "./helpers/meeting-app.js";
import { cat, mix, noise, s16, silence, syllables } from "./helpers/synthetic-sound.js";

/**
 * #465 — the meeting's place, chosen at its start: `usual` (and none given) keeps the rule of meetings-recheck.test.ts,
 * `loud_room` also sends voices buried in a steady noise. The speaker model is a fake that answers what the test says;
 * synthetic sound only, never played; the service runs its own default speech check (`speech: "production"`).
 */
vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

type App = Awaited<ReturnType<typeof start>>;
type Answer = Awaited<ReturnType<AudioRunner["diarize"]>>;
type Look = (secs: number, signal: AbortSignal | undefined) => Answer | Promise<Answer>;
type Place = MeetingPlace | undefined;
const secs = (b: Buffer) => b.length / 2 / RATE;
const tenth = (x: number) => Math.round(x * 10) / 10;
const pieceOf = (x: Float64Array) => Buffer.concat([WEBM_HEAD, s16(x)]);
const voices = (...t: [number, number][]): Answer => ({
  ok: true,
  turns: t.map(([start, end]): SpeakerTurn => ({ speaker: 0, start, end })),
});
/** Long syllables: a voice's loudest part lasts. */
const talk = (lenMs: number, db: number) => syllables(lenMs, db, { syllableMs: 240, periodMs: 400 });

/** `look` answers the second look (`check.wav`), `text` is Whisper's answer (its parts: one segment each). */
async function app(look: Look, text: string | string[] = "말했어요.") {
  const sent: Buffer[] = [];
  const looks: number[] = [];
  const { runner } = scripted();
  const fake: AudioRunner = {
    ...runner,
    async transcribe(job) {
      sent.push(readWavPcm(job.wav)!);
      const segments = [text].flat().map((x, i) => ({ start: i, end: i + 1, text: x }));
      return { ok: true, segments };
    },
    async diarize(job, signal) {
      if (path.basename(job.wav) !== "check.wav") return voices();
      const n = secs(readWavPcm(job.wav)!);
      looks.push(tenth(n));
      return look(n, signal);
    },
  };
  const t = await start({ speech: "production", runner: fake });
  return { t, sent, looks };
}
async function create(t: App, place: Place) {
  const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", place ? { place } : {});
  expect(r.statusCode, r.body).toBe(201);
  return r.json<CreateMeetingResponse>();
}
const rows = (t: App, id: string) =>
  t.db
    .select()
    .from(meetingPieces)
    .where(eq(meetingPieces.meetingId, id))
    .orderBy(asc(meetingPieces.seq))
    .all()
    .map((r) => [r.status, r.errorCode, r.offsetMs, r.durationMs, r.unitStartMs, r.cutMs]);
const said = async (t: App, id: string) => (await t.segments(id)).map((s) => [s.text, s.startMs]);
/** The meetings held in a loud room, as the service has them in memory. */
const loud = (t: App) => [...(t.app.meetings as unknown as { loudRooms: Set<string> }).loudRooms];

/** A meeting of one piece, its last: what was sent (seconds), its row, and its sentences. */
async function one(place: Place, x: Float64Array, look: Look, text?: string | string[]) {
  const { t, sent } = await app(look, text);
  const m = await create(t, place);
  await t.finish(m, 1);
  await t.upload(m, 1, pieceOf(x));
  await t.idle();
  const id = m.conversation.id;
  const out = { sent: sent.map(secs), rows: rows(t, id), said: (await said(t, id)).map((s) => s[0]) };
  await t.app.close();
  closers.pop();
  return out;
}
/** A meeting of two 30 s pieces: a piece, a unit carried over the cut, and the last tail. */
async function two(t: App, place: Place, x: Float64Array) {
  const m = await create(t, place);
  await t.upload(m, 1, pieceOf(x));
  await t.idle();
  await t.upload(m, 2, pieceOf(x));
  await t.idle();
  await t.finish(m, 2);
  await t.idle();
  return m.conversation.id;
}

/** 30 s of steady noise (`x` over it), cut in a dip at 27.1 s. */
const piece30 = (db: number, x: Float64Array = silence(0), tail: Float64Array = silence(0)) =>
  cat(mix(noise(27_000, db, 1), x), silence(400), mix(noise(2600, db, 2), tail));
/** Nothing stands out: the noise, with a voice in it only where the model says so. */
const buried = () => noise(26_000, -30, 4);
/** Speech the check sends by itself, then only the noise. */
const before = () => mix(noise(26_000, -45, 4), cat(talk(8000, -20), silence(18_000)));
/** Speech too faint for the check that stands out of a quiet room, 4–10 s. */
const faint = () => mix(noise(26_000, -75, 4), cat(silence(4000), talk(6000, -60), silence(16_000)));
const done26 = [["done", null, 0, 26_000, 0, null]];
const done30s = [
  ["done", null, 0, 30_000, 0, 27_100],
  ["done", null, 30_000, 30_000, 27_100, null],
];
const all: Look = (n) => voices([0, n]);
/** A voice almost to the unit's end, at most to 21 s. */
const HEARD: Look = (n) => voices([0.2, Math.min(21, n - 0.6)]);
const FAILS: [string, Look][] = [
  ["a failed answer", () => ({ ok: false, code: "audio_failed" })],
  [
    "an exception",
    () => {
      throw new Error("boom");
    },
  ],
];

describe("#465 withVoices: a buried voice", () => {
  const unit = s16(noise(10_000, -30, 4));
  /** Seconds sent of a unit: [by default, with buried voices]. */
  const of = (pcm: Buffer, sure: number, ...v: [number, number][]) =>
    [false, true].map(
      (b) =>
        withVoices(
          pcm,
          Math.round(sure * RATE),
          v.map(([start, end]) => ({ start, end })),
          b,
        ) / RATE,
    );
  /** … of 10 s of steady noise. */
  const at = (sure: number, ...v: [number, number][]) => of(unit, sure, ...v);
  /** One sample, in seconds. */
  const s = 1 / RATE;

  it("C5: counts from 1 s on — of what is left of it after the sound sent anyway", () => {
    expect(at(0, [2, 3])).toEqual([0, 3.5]);
    expect(at(0, [2, 2.99])).toEqual([0, 0]);
    expect(at(4, [5, 6])).toEqual([4, 6.5]);
    expect(at(4, [5, 5.99])).toEqual([4, 4]);
    // Inside the unit at most, and up to the last one that counts.
    expect(at(0, [2, 9.8])).toEqual([0, 10]);
    expect(at(0, [2, 3], [5, 7], [8, 8.5])).toEqual([0, 7.5]);
  });

  it("C5: shorter, only when it goes on from the sound sent: begun at most 0.1 s after it", () => {
    expect(at(4, [4.1, 4.6])).toEqual([4, 5.1]);
    expect(at(4, [4.12, 4.6])).toEqual([4, 4]);
    expect(at(4, [3, 4.8])).toEqual([4, 5.3]);
    // Over before the sound sent is: nothing of it is left.
    expect(at(4, [3, 3.9])).toEqual([4, 4]);
    expect(at(4, [2, 4])).toEqual([4, 4]);
    // Nothing sent: there is nothing to go on from.
    expect(at(0, [0, 0.9])).toEqual([0, 0]);
    // No chain from one short voice to the next.
    expect(at(4, [4, 4.6], [4.7, 5.3])).toEqual([4, 5.1]);
  });

  it("C3, C4, C5: both bounds are met in whole samples, however the seconds are written", () => {
    // Their differences in seconds are a hair off: 1 s, 0.1 s after 16 s, nothing left after 8.06 s.
    expect(at(0, [4.03, 5.03])).toEqual([0, 5.53]);
    expect(of(s16(noise(20_000, -30, 4)), 16, [16.1, 16.8])).toEqual([16, 17.3]);
    expect(at(8.06, [7.8, 8.06])).toEqual([8.06, 8.06]);
    // One sample inside, and one outside.
    expect(at(0, [4.03, 5.03 + s])).toEqual([0, 88_481 / RATE]);
    expect(at(0, [4.03, 5.03 - s])).toEqual([0, 0]);
    expect(at(4, [4.1 - s, 4.6])).toEqual([4, 5.1]);
    expect(at(4, [4.1 + s, 4.6])).toEqual([4, 4]);
    expect(at(8.06, [7.8, 8.06 + s])).toEqual([8.06, 136_961 / RATE]);
    expect(at(8.06, [7.8, 8.06 - s])).toEqual([8.06, 8.06]);
  });

  it("C3, C4: an answer past the unit's end, within the 20 ms the shared check lets by, adds no buried voice", () => {
    expect(at(0, [9.01, 10.01])).toEqual([0, 0]);
    expect(at(4, [4.05, 10.01])).toEqual([4, 4]);
    expect(at(0, [2, 3], [9.5, 10.01])).toEqual([0, 0]);
    expect(at(0, [5, 10 + s])).toEqual([0, 0]);
    expect(at(0, [5, 10])).toEqual([0, 10]);
    // A voice that stands out counts as by default.
    const clear = s16(faint());
    expect(of(clear, 0, [4, 9.9], [20, 26.01])).toEqual([10.4, 10.4]);
    expect(of(clear, 0, [4, 26.01])).toEqual([26, 26]);
  });

  it("an answer with a voice more than 20 ms past the unit's end is none in both", () => {
    expect(at(2, [3, 10])).toEqual([2, 10]);
    expect(at(2, [3, 11])).toEqual([2, 2]);
    expect(at(2, [3, 5], [6, 10.1])).toEqual([2, 2]);
  });
});

describe("#465 the place, through the service", () => {
  it("C5, C8: `loud_room` sends a buried voice up to its end and 0.5 s in every unit — piece, carried unit, last tail", async () => {
    const { t, sent, looks } = await app(HEARD);
    const id = await two(t, "loud_room", piece30(-30));
    expect(looks).toEqual([27.1, 30, 2.9]);
    expect(sent.map((b) => tenth(secs(b)))).toEqual([21.5, 21.5, 2.8]);
    expect(await said(t, id)).toEqual([
      ["말했어요.", 0],
      ["말했어요.", 27_100],
      ["말했어요.", 57_100],
    ]);
    expect(rows(t, id)).toEqual(done30s);
  });

  for (const place of ["usual", undefined] as const)
    it(`C6, C8: ${place ?? "no place given"}: the same sound and answers — nothing sent, the pieces done with their places and lengths`, async () => {
      const { t, sent, looks } = await app(HEARD);
      const id = await two(t, place, piece30(-30));
      expect(looks).toEqual([27.1, 30, 2.9]);
      expect(sent).toEqual([]);
      expect(await said(t, id)).toEqual([]);
      expect(rows(t, id)).toEqual(done30s);
      expect(await t.view(id)).toMatchObject({ errorCode: null, transcribedUntilMs: 60_000 });
    });

  it("C1, C2 in `loud_room`: a voice that stands out is sent as by default; never less than the check's part", async () => {
    expect(speechInput(s16(faint()))).toBeUndefined();
    for (const place of ["usual", "loud_room"] as const) {
      expect((await one(place, faint(), () => voices([4, 9.9]))).sent, place).toEqual([10.4]);
      const own = secs(speechInput(s16(before()))!.input);
      expect(own).toBeLessThan(9);
      for (const heard of [voices(), voices([0, 3])])
        expect((await one(place, before(), () => heard)).sent, place).toEqual([own]);
    }
  });

  it("C5: the last 0.6 s of speech, as loud as the noise and begun 0.1 s after the part sent anyway, is sent to its end", async () => {
    const last = talk(600, -45);
    const rms = (x: Float64Array) => Math.sqrt(x.reduce((sum, y) => sum + y * y, 0) / x.length);
    const bed = noise(26_000, -45, 4);
    const level = rms(bed.slice(25.4 * RATE)) / rms(last);
    const x = mix(
      bed,
      cat(
        silence(200),
        talk(24_600, -20),
        silence(600),
        last.map((y) => y * level),
      ),
    );
    expect(secs(speechInput(s16(x))!.input)).toBe(25.3);
    // The same moment, written two ways (the model's frames are 0.01 s: 2540 of them).
    for (const start of [25.4, 2540 * 0.01]) {
      expect((await one("usual", x, () => voices([start, 26]))).sent, String(start)).toEqual([25.3]);
      expect((await one("loud_room", x, () => voices([start, 26]))).sent, String(start)).toEqual([26]);
    }
  });

  for (const [name, look] of [["no voice", () => voices()] as [string, Look], ...FAILS])
    it(`C3, C4 in \`loud_room\`: ${name}: steady noise is not sent, and speech before it is sent as without the look`, async () => {
      expect(await one("loud_room", buried(), look)).toEqual({ sent: [], rows: done26, said: [] });
      expect(await one("loud_room", before(), look)).toEqual({
        sent: [secs(speechInput(s16(before()))!.input)],
        rows: done26,
        said: ["말했어요."],
      });
    });

  // What the user accepted (2026-12-26): `loud_room` has nothing against the model hearing a voice in the noise.
  it("C3, C4's exception: a voice wrongly heard in the noise is sent in `loud_room` only — a long one, or a short one going on from speech", async () => {
    const own = secs(speechInput(s16(before()))!.input);
    const short: Look = () => voices([own - 0.2, own + 0.5]);
    const apart: Look = () => voices([own + 0.2, own + 0.9]);
    for (const [x, look, usual, room] of [
      [buried, all, [], [26]],
      [before, all, [own], [26]],
      [before, short, [own], [own + 1]],
      [before, apart, [own], [own]],
    ] as [() => Float64Array, Look, number[], number[]][]) {
      expect((await one("usual", x(), look)).sent).toEqual(usual);
      expect((await one("loud_room", x(), look)).sent.map((s) => Math.round(s * 1000) / 1000)).toEqual(
        room.map((s) => Math.round(s * 1000) / 1000),
      );
    }
  });

  /** A loud room's first piece said and stored; then the look held open in piece 2's unit or in piece 1's last tail. */
  async function during(way: "piece" | "flush") {
    let seen!: () => void;
    const started = new Promise<void>((r) => (seen = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let on = false;
    const a = await app(async (n, signal) => {
      if (on) {
        seen();
        const aborted = new Promise<void>((r) =>
          signal?.addEventListener("abort", () => r(), { once: true }),
        );
        await Promise.race([held, aborted]);
      }
      return HEARD(n, signal);
    });
    const m = await create(a.t, "loud_room");
    await a.t.upload(m, 1, pieceOf(piece30(-30)));
    await a.t.idle();
    expect(a.sent).toHaveLength(1);
    on = true;
    if (way === "piece") await a.t.upload(m, 2, pieceOf(piece30(-30)));
    else await a.t.finish(m, 1);
    await started;
    return { ...a, release, id: m.conversation.id };
  }
  for (const way of ["piece", "flush"] as const)
    for (const how of ["nothing", "stop", "delete", "permission"] as const)
      it(`C4 in \`loud_room\`: ${how} during the look (${way}): ${how === "nothing" ? "the unit is sent" : "nothing transcribed, no new sentence; the place forgotten"}`, async () => {
        const { t, sent, id, release } = await during(way);
        expect(loud(t)).toEqual([id]);
        const allow = async (skills: string[]) => {
          const url = `/api/admin/users/${t.f.users.owner.id}/skills`;
          expect((await t.api(t.f.cookies.admin, "PUT", url, { skills })).statusCode).toBe(200);
        };
        if (how === "stop") await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {});
        else if (how === "delete") await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
        else if (how === "permission") await allow(["python-scratchpad"]);
        release();
        await t.idle();
        if (how === "nothing") return expect(sent).toHaveLength(2);
        expect(sent).toHaveLength(1);
        expect(loud(t)).toEqual([]);
        if (how === "delete") return expect(rows(t, id)).toEqual([]);
        if (how === "permission") await allow(["python-scratchpad", AUDIO_SKILL]);
        await t.idle();
        expect(t.app.meetings!.view(id)!.status).toBe("stopped");
        expect(sent).toHaveLength(1);
        expect(await said(t, id)).toEqual([["말했어요.", 0]]);
      });

  it("C8: the place is the meeting's own: forgotten once it ended, the next meeting is `usual`", async () => {
    const { t, sent } = await app(HEARD);
    const first = await create(t, "loud_room");
    expect(loud(t)).toEqual([first.conversation.id]);
    await t.upload(first, 1, pieceOf(piece30(-30)));
    await t.idle();
    expect(loud(t)).toEqual([first.conversation.id]);
    await t.finish(first, 1);
    await t.settle(first.conversation.id);
    expect(sent).toHaveLength(2);
    expect(loud(t)).toEqual([]);
    await two(t, undefined, piece30(-30));
    expect(sent).toHaveLength(2);
    expect(loud(t)).toEqual([]);
  });

  it("C8: a place not known, or none at all (null), is refused: no meeting made", async () => {
    const { t } = await app(HEARD);
    for (const place of ["cafe", "", null, true]) {
      const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { place });
      expect(r.statusCode, String(place)).toBe(400);
    }
    expect(t.db.select().from(meetings).all()).toEqual([]);
    // Refused by the service (one open already): the open one's place stands, the refused one's is not kept.
    const m = await create(t, "usual");
    expect((await t.api(t.f.cookies.owner, "POST", "/api/meetings", { place: "loud_room" })).statusCode).toBe(
      409,
    );
    expect(loud(t)).toEqual([]);
    expect(m.meeting.status).toBe("recording");
  });
});

describe("#465 C9: an answer made only of known invented phrases", () => {
  it("goes when only a buried voice was heard — phrases in a row, split over segments, and marks alone too", async () => {
    for (const text of [
      "감사합니다.",
      "안녕히 계세요.",
      "감사합니다. 고맙습니다. 감사합니다.",
      ["다음 영상에서", "만나요."],
      "…",
    ])
      expect(await one("loud_room", buried(), all, text), String(text)).toEqual({
        sent: [26],
        rows: done26,
        said: [],
      });
  });

  it("goes from a last tail as well", async () => {
    const { t, sent } = await app(HEARD, "감사합니다.");
    const id = await two(t, "loud_room", piece30(-30));
    expect(sent).toHaveLength(3);
    expect(await said(t, id)).toEqual([]);
    expect(rows(t, id)).toEqual(done30s);
  });

  it("stays with anything else said, and in another writing", async () => {
    for (const text of ["네, 감사합니다.", "さくら", ["감사합니다.", "시작할게요."]])
      expect((await one("loud_room", buried(), all, text)).said).toEqual([text].flat());
  });

  it("stays in both places when a voice stands out, or the check sends the unit", async () => {
    for (const [name, x, look] of [
      ["a clear voice", faint, () => voices([4, 10])],
      ["a clear voice, then a buried one", faint, () => voices([4, 10], [12, 20])],
      ["the check's part, then a buried one", before, () => voices([8.6, 26])],
    ] as [string, () => Float64Array, Look][])
      for (const place of ["usual", "loud_room"] as const)
        expect((await one(place, x(), look, "감사합니다.")).said, `${name}, ${place}`).toEqual([
          "감사합니다.",
        ]);
  });

  it("stays in a last tail with a clear voice", async () => {
    const x = piece30(-78, talk(26_000, -60), talk(2300, -60));
    const { t, sent } = await app(HEARD, "감사합니다.");
    const id = await two(t, "loud_room", x);
    expect(sent).toHaveLength(3);
    expect((await said(t, id)).map((s) => s[0])).toEqual(["감사합니다.", "감사합니다.", "감사합니다."]);
  });
});
