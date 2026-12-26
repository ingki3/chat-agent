import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AUDIO_SKILL, type CreateMeetingResponse, type UploadedFile } from "@agentlee/shared";
import { asc, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUDIO_DIR } from "../src/audio/packages.js";
import {
  sandboxedAudioRunner,
  type AudioRunner,
  type ModelsJob,
  type Segment,
  type SpeakerTurn,
} from "../src/audio/runner.js";
import { meetingPieces } from "../src/db/schema.js";
import { RATE, readWavPcm } from "../src/meetings/pcm.js";
import {
  aloneIn,
  hasWord,
  missedWords,
  restOf,
  saidAlone,
  speechInput,
  withVoices,
  type Alone,
} from "../src/meetings/provisional.js";
import { mayInsert } from "../src/meetings/redact.js";
import { knownSecrets, KnownSecrets } from "../src/secrets/known.js";
import { AVAILABLE, closers, scripted, start, tmp, WEBM_HEAD, WRITE } from "./helpers/meeting-app.js";
import { cat, mix, ms, noise, s16, silence, syllables } from "./helpers/synthetic-sound.js";

/**
 * #465 — a short word Whisper left out of a unit (an answer after a pause) is transcribed once more by itself and put
 * in at its time. Synthetic sound only, never played; fake models answer what the test says; the service runs its own
 * default speech check (`speech: "production"`).
 */
vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

type App = Awaited<ReturnType<typeof start>>;
const pieceOf = (x: Float64Array) => Buffer.concat([WEBM_HEAD, s16(x)]);
const secs = (b: Buffer) => b.length / 2 / RATE;
const seg = (start: number, end: number, text: string): Segment => ({ start, end, text });
const turns = (...t: [number, number][]): SpeakerTurn[] =>
  t.map(([start, end]) => ({ speaker: 0, start, end }));
/** Long syllables: a voice's loudest part lasts. */
const talk = (lenMs: number, db: number) => syllables(lenMs, db, { syllableMs: 240, periodMs: 400 });
const said = async (t: App, id: string) => (await t.segments(id)).map((s) => [s.text, s.startMs, s.endMs]);
const texts = async (t: App, id: string) => (await t.segments(id)).map((s) => s.text);
const rows = (t: App, id: string) =>
  t.db
    .select()
    .from(meetingPieces)
    .where(eq(meetingPieces.meetingId, id))
    .orderBy(asc(meetingPieces.seq))
    .all()
    .map((r) => [r.status, r.errorCode]);
const scratch = (t: App) => {
  const dir = path.join(t.dataDir, "meeting-scratch");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

/** Talk to 8 s, a word at 11–11.6 s, faint talk the check misses 15–23 s, quiet to 26 s (a last piece: one unit). */
const sound = () =>
  mix(
    noise(26_000, -75, 4),
    cat(talk(8000, -20), silence(3000), talk(600, -25), silence(3400), talk(8000, -60), silence(3000)),
  );
const OWN = [seg(0, 8, "먼저 말합니다."), seg(15, 23, "멀리서 말합니다.")];
const NE = [[seg(10.9, 12, "네.")]];

type Asked = Awaited<ReturnType<AudioRunner["diarize"]>>;
/** The `n`-th question (1, 2, …), about `s` seconds of sound. */
type Look = (n: number, signal: AbortSignal | undefined, s: number) => Asked | Promise<Asked>;
type Words = (
  job: ModelsJob,
  n: number,
  signal: AbortSignal | undefined,
) => ReturnType<AudioRunner["transcribe"]>;
/** The far talk heard when asked about the rest; the word (11–11.6 s) when asked about it by itself. */
const LOOK: Look = (n) => ({ ok: true, turns: n === 1 ? turns([15, 22.9]) : turns([11, 11.6]) });

/** `look` answers the questions about a unit (`n`: 1, 2, …), `words` Whisper's calls; the speakers' step hears nobody. */
function rig(look: Look, words: Words) {
  const asked: Buffer[] = [];
  const jobs: ModelsJob[] = [];
  const sent: Buffer[] = [];
  const { runner } = scripted();
  const fake: AudioRunner = {
    ...runner,
    async transcribe(job, signal) {
      jobs.push(job);
      sent.push(readWavPcm(job.wav)!);
      return words(job, jobs.length, signal);
    },
    async diarize(job, signal) {
      if (path.basename(job.wav) !== "check.wav") return { ok: true, turns: [] };
      asked.push(readWavPcm(job.wav)!);
      return look(asked.length, signal, secs(asked.at(-1)!));
    },
  };
  return { fake, asked, jobs, sent };
}
const answers =
  (own: Segment[], again?: Segment[][]): Words =>
  async (job) => ({ ok: true, segments: own, ...(job.again && again ? { again } : {}) });

/** One meeting of one last piece, driven to its words. */
async function run(
  o: {
    own?: Segment[];
    again?: Segment[][] | undefined;
    look?: Look;
    pcm?: Float64Array;
    loud?: boolean;
  } = {},
) {
  const r = rig(o.look ?? LOOK, answers(o.own ?? OWN, o.again));
  const t = await start({ speech: "production", runner: r.fake });
  const m = o.loud ? await loudMeeting(t) : await t.create();
  const id = m.conversation.id;
  await t.finish(m, 1);
  await t.upload(m, 1, pieceOf(o.pcm ?? sound()));
  await t.idle();
  return { ...r, t, id, said: await said(t, id), texts: await texts(t, id) };
}
async function loudMeeting(t: App) {
  const r = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { place: "loud_room" });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<CreateMeetingResponse>();
}
const TODAY = OWN.map((s) => [s.text, s.start * 1000, s.end * 1000]);

describe("#465 aloneIn: the short sounds standing alone in a unit", () => {
  /** A tone with whole periods in every 20 ms frame: each frame's level is exactly `db`. */
  const tone = (lenMs: number, db: number) => {
    const out = new Float64Array(ms(lenMs));
    const amp = 32768 * 10 ** (db / 20) * Math.SQRT2;
    for (let i = 0; i < out.length; i++) out[i] = amp * Math.sin((2 * Math.PI * 200 * i) / RATE);
    return out;
  };
  const BED = -50;
  /** Runs `[ms, dB over the surroundings]`. */
  const unit = (...x: [number, number][]) => s16(cat(...x.map(([n, over]) => tone(n, BED + over))));
  const found = (...x: [number, number][]) =>
    aloneIn(unit(...x)).map((a) => [a.start, a.end].map((n) => Math.round((n / RATE) * 100) / 100));

  it("C1-1: at most 2.2 s long, 8 dB over the surroundings, 0.08 s in a row", () => {
    expect(found([3000, 0], [2200, 20], [6000, 0])).toEqual([[3, 5.2]]);
    expect(found([3000, 0], [2220, 20], [6000, 0])).toEqual([]);
    expect(found([3000, 0], [600, 8.2], [3000, 0])).toEqual([[3, 3.6]]);
    expect(found([3000, 0], [600, 7.8], [3000, 0])).toEqual([]);
    expect(found([3000, 0], [80, 20], [3000, 0])).toEqual([[3, 3.08]]);
    expect(found([3000, 0], [60, 20], [3000, 0])).toEqual([]);
  });

  it("C1-1: 1.5 s on each side with nothing 5 dB over the surroundings; the unit's edges are quiet", () => {
    const loud: [number, number] = [4000, 20];
    expect(found(loud, [1500, 0], [600, 20], [1500, 0], loud, [4000, 0])).toEqual([[5.5, 6.1]]);
    expect(found(loud, [1480, 0], [600, 20], [1500, 0], loud, [4000, 0])).toEqual([]);
    expect(found(loud, [1500, 0], [600, 20], [1480, 0], loud, [4000, 0])).toEqual([]);
    // A neighbour under the 8 dB of a clear sound counts from 5 dB on.
    for (const [near, want] of [
      [5.2, []],
      [4.8, [[5, 5.6]]],
    ] as const) {
      expect(found([3000, 0], [600, near], [1400, 0], [600, 20], [4000, 0])).toEqual(want);
      const after = want.map(() => [3, 3.6]);
      expect(found([3000, 0], [600, 20], [1400, 0], [600, near], [4000, 0])).toEqual(after);
    }
    expect(found([600, 20], [4000, 0])).toEqual([[0, 0.6]]);
    expect(found([4000, 0], [600, 20])).toEqual([[4, 4.6]]);
  });

  it("C1-1: none in a unit under 4 s", () => {
    expect(found([2000, 0], [400, 20], [1600, 0])).toEqual([[2, 2.4]]);
    expect(found([2000, 0], [400, 20], [1580, 0])).toEqual([]);
  });

  it("its span is 0.3 s before to 0.5 s after, inside the unit; the quiet around it runs to the next sounds", () => {
    const at = (...x: [number, number][]) =>
      aloneIn(unit(...x)).map((a) => [a.from, a.to, a.after, a.before].map((n) => n / RATE));
    expect(at([3000, 20], [2000, 0], [600, 20], [3000, 0], [4000, 20], [4000, 0])).toEqual([
      [4.7, 6.1, 3, 8.6],
    ]);
    expect(at([100, 0], [600, 20], [4000, 0])).toEqual([[0, 1.2, 0, 4.7]]);
    expect(at([4000, 0], [600, 20], [200, 0])).toEqual([[3.7, 4.8, 0, 4.8]]);
  });

  it("C6-1: the first six of those the model heard a voice in, 0.1 s at least; an answer past the unit's end is none", () => {
    const pcm = unit(
      [2000, 0],
      ...Array.from(
        { length: 8 },
        () =>
          [
            [500, 20],
            [2000, 0],
          ] as [number, number][],
      ).flat(),
    );
    const all = aloneIn(pcm);
    expect(all).toHaveLength(8);
    const span = (a: Alone, len = 0.5) => ({ start: a.start / RATE, end: a.start / RATE + len });
    expect(
      saidAlone(
        pcm,
        all,
        all.map((a) => span(a)),
      ),
    ).toEqual(all.slice(0, 6));
    // The second one not heard: the next takes its place.
    expect(
      saidAlone(
        pcm,
        all,
        all.filter((_, i) => i !== 1).map((a) => span(a)),
      ),
    ).toEqual(all.filter((_, i) => i !== 1).slice(0, 6));
    expect(saidAlone(pcm, all, [span(all[0]!, 0.11)])).toEqual([all[0]]);
    expect(saidAlone(pcm, all, [span(all[0]!, 0.09)])).toEqual([]);
    const n = pcm.length / 2 / RATE;
    expect(saidAlone(pcm, all, [span(all[0]!), { start: n - 1, end: n + 0.01 }])).toEqual([all[0]]);
    expect(saidAlone(pcm, all, [span(all[0]!), { start: n - 1, end: n + 0.03 }])).toEqual([]);
  });

  it("C3-1: the voice is in the clear sound itself, not beside it; one of 0.1 s can be heard, of 0.08 s never", () => {
    const pcm = unit([3000, 0], [600, 20], [3000, 0]);
    const all = aloneIn(pcm);
    expect(all.map((a) => [a.from, a.start, a.end, a.to].map((n) => n / RATE))).toEqual([[2.7, 3, 3.6, 4.1]]);
    const heard = (start: number, end: number) => saidAlone(pcm, all, [{ start, end }]).length;
    expect([heard(2.5, 3), heard(3.6, 4.1), heard(2.5, 3.09), heard(3.51, 4.1)]).toEqual([0, 0, 0, 0]);
    expect([heard(2.5, 3.11), heard(3.49, 4.1), heard(2.5, 4.1)]).toEqual([1, 1, 1]);
    // Two voices, one on each side.
    expect(saidAlone(pcm, all, turns([2.5, 3], [3.6, 4.1]))).toEqual([]);
    for (const [len, n] of [
      [100, 1],
      [80, 0],
    ] as const) {
      const short = unit([3000, 0], [len, 20], [3000, 0]);
      expect(aloneIn(short)).toHaveLength(1);
      expect(saidAlone(short, aloneIn(short), turns([2, 5]))).toHaveLength(n);
    }
  });
});

describe("#465 saidAlone: 0.1 s of the clear sound, in whole samples", () => {
  it("C3-1: a voice that ends, or begins, 0.1 s into it is in it wherever it stands; 0.09 s is not", () => {
    const pcm = Buffer.alloc(35 * RATE * 2);
    const wrong: string[] = [];
    let inexact = 0;
    // Every 0.01 s, as the number written so and as the model counts it up (k × 0.01).
    for (const time of [(k: number) => k / 100, (k: number) => k * 0.01])
      for (let k = 100; k <= 3300; k++) {
        const a = {
          start: k * 160,
          end: k * 160 + RATE,
          from: 0,
          to: 35 * RATE,
          after: 0,
          before: 35 * RATE,
        };
        const heard = (start: number, end: number) =>
          saidAlone(pcm, [a], [{ start: time(start), end: time(end) }]).length;
        for (const [cs, n] of [
          [9, 0],
          [10, 1],
          [11, 1],
        ] as const) {
          if (heard(k - 50, k + cs) !== n) wrong.push(`ends ${cs} at ${k}`);
          if (heard(k + 100 - cs, k + 150) !== n) wrong.push(`begins ${cs} at ${k}`);
        }
        if (!Number.isInteger(time(k) * RATE)) inexact++;
      }
    expect(wrong).toEqual([]);
    // Times whose product with the rate is not a whole number are among them.
    expect(inexact).toBeGreaterThan(400);
  });

  it("C5-1: an answer that ends 20 ms past the unit's end counts whatever the unit's length; 21 ms past it does not", () => {
    const pcm = Buffer.alloc(35 * RATE * 2);
    const a = { start: RATE, end: 2 * RATE, from: 0, to: 3 * RATE, after: 0, before: 4 * RATE };
    const wrong: string[] = [];
    const inexact = [0, 0];
    // Units of 4–35 s, every 0.01 s; the times as numbers written so and as the model counts them up (k × 0.01).
    for (const [i, time] of [(k: number) => k / 100, (k: number) => k * 0.01].entries())
      for (let k = 400; k <= 3500; k++) {
        const unit = pcm.subarray(0, k * 160 * 2);
        for (const [past, n] of [
          [-0.001, 1],
          [0, 1],
          [0.001, 0],
        ] as const)
          if (saidAlone(unit, [a], [{ start: 1, end: time(k + 2) + past }]).length !== n)
            wrong.push(`${20 + past * 1000} ms past ${k}`);
        if (time(k + 2) * RATE > k * 160 + 320) inexact[i]!++;
      }
    expect(wrong).toEqual([]);
    // Times that as real numbers lie past the 20 ms are among them, in both ways of writing.
    expect(inexact[0]).toBeGreaterThan(20);
    expect(inexact[1]).toBeGreaterThan(400);
  });
});

describe("#465 what a unit's words lack", () => {
  /** A word at 10–10.5 s; the sound before it ends at 8 s, the next begins at 12.5 s. */
  const at = {
    start: 10 * RATE,
    end: 10.5 * RATE,
    from: 9.7 * RATE,
    to: 11 * RATE,
    after: 8 * RATE,
    before: 12.5 * RATE,
  };
  const inMs = (s: Segment) => ({ ...s, start: s.start * 1000, end: s.end * 1000 });

  it("C2-2: hasWord: a segment in the quiet around the word has it, 0.3 s loose on each side; one ended 1.5 s before it not", () => {
    const has = (a: number, b: number, text: string, word = "네.") =>
      hasWord([inMs(seg(a, b, text))], at, word);
    expect(has(9.9, 10.6, "아니요")).toBe(true);
    expect(has(7.7, 12.8, "아니요")).toBe(true);
    expect(has(7.69, 12.8, "아니요")).toBe(false);
    expect(has(7.7, 12.81, "아니요")).toBe(false);
    expect(has(8, 8.51, "아니요")).toBe(true);
    expect(has(8, 8.5, "아니요")).toBe(false);
    expect(has(10, 10.5, "…")).toBe(false);
  });

  it("C2-2: hasWord: from before, it must end at the word with the word itself; running on past the quiet it is the next sentence", () => {
    const has = (a: number, b: number, text: string, word = "네.") =>
      hasWord([inMs(seg(a, b, text))], at, word);
    expect(has(0, 10.4, "좋습니다. 네")).toBe(true);
    expect(has(0, 10.4, "그건 별로 좋습니다")).toBe(false);
    expect(has(0, 10.4, "네, 그건 좋습니다")).toBe(false);
    expect(has(0, 10, "좋습니다. 네")).toBe(false);
    expect(has(0, 10.4, "좋습니다", "…")).toBe(false);
    expect(has(10, 16, "네. 다음 안건입니다")).toBe(false);
    expect(has(0, 16, "그리고 네")).toBe(false);
  });

  it("C2-2: a sentence over two words is judged for each: it has the one it ends in, not the one inside it", () => {
    const next = { ...at, start: 14 * RATE, end: 14.5 * RATE, after: 10.5 * RATE, before: 20 * RATE };
    const over = [inMs(seg(0, 14.4, "그렇게 합시다. 좋아요"))];
    expect(hasWord(over, at, "네")).toBe(false);
    expect(hasWord(over, next, "좋아요.")).toBe(true);
  });

  const word = (a: Segment[], own: Segment[] = []) => missedWords(own.map(inMs), [at], [a.map(inMs)]);

  it("C3-2: known phrases and marks alone are not taken, nor what begins outside the span; an end past it is cut", () => {
    expect(word([seg(9.9, 10.6, "네.")])).toEqual([inMs(seg(9.9, 10.6, "네."))]);
    for (const text of ["감사합니다.", "시청해 주셔서 감사합니다.", "…", "?!", "요ぜ".normalize("NFD")])
      expect(word([seg(9.9, 10.6, text)]), text).toEqual([]);
    // Marks a variation selector (U+FE0F) follows, emoji, blanks: no letter or digit in them.
    const vs = String.fromCodePoint(0xfe0f);
    const joined = ["👩", "💻"].join(String.fromCodePoint(0x200d));
    for (const text of [
      `‼${vs}`,
      `…${vs}`,
      `❤${vs}`,
      "👍",
      "👍🏽",
      joined,
      "♪♪",
      "",
      "  ",
      vs,
      `감사합니다‼${vs}`,
    ])
      expect(word([seg(9.9, 10.6, text)]), JSON.stringify(text)).toEqual([]);
    expect(word([seg(9.9, 10.2, "네."), seg(10.2, 10.6, `‼${vs}`)])).toEqual([inMs(seg(9.9, 10.2, "네."))]);
    for (const text of [`네‼${vs}`, "3", "OK 👍"]) expect(word([seg(9.9, 10.6, text)]), text).toHaveLength(1);
    expect(word([seg(9.69, 10.6, "네.")])).toEqual([]);
    expect(word([seg(11, 11.4, "네.")])).toEqual([]);
    expect(word([seg(9.7, 13, "네.")])).toEqual([inMs(seg(9.7, 11, "네."))]);
    expect(word([seg(9.8, 10.2, "네."), seg(10.2, 10.6, "네.")])).toHaveLength(2);
  });

  it("the word's own text decides whether it is there; answers that are not one for each word: none taken", () => {
    const own = [seg(0, 10.4, "좋습니다. 네")];
    expect(word([seg(9.9, 10.6, "네.")], own)).toEqual([]);
    expect(word([seg(9.9, 10.6, "아니요.")], own)).toHaveLength(1);
    const a = [inMs(seg(9.9, 10.6, "네."))];
    expect(missedWords([], [at, at], [a])).toEqual([]);
    expect(missedWords([], [at], [a, a])).toEqual([]);
    expect(missedWords([], [at], [])).toEqual([]);
  });

  it("mayInsert: the held words count; one letter of a value is enough", () => {
    const reg = new KnownSecrets();
    reg.add("Xq7SYNTHvalue465abc");
    expect(mayInsert(undefined, ["가", "나"], [0, 1, 2], reg)).toBe(true);
    expect(mayInsert(undefined, ["가 X", "나"], [1], reg)).toBe(true);
    expect(mayInsert(undefined, ["가 X"], [1], reg)).toBe(false);
    expect(mayInsert(undefined, ["가 X"], [0], reg)).toBe(true);
    const held = { parts: [{ rowId: "r", index: 0, raw: "가 Xq7SYNTH" }], masks: [] };
    expect(mayInsert(held, ["value465abc 끝"], [0], reg)).toBe(false);
    expect(mayInsert(held, ["value465abc 끝"], [1], reg)).toBe(true);
    expect(mayInsert(held, ["value465abc 끝"], [1, 0], reg)).toBe(false);
  });
});

describe("#465 the transcribing program (transcribe.py over a fake library)", () => {
  /** A python3 on this machine: the program runs as the server starts it, only its library is a fake one. */
  const py = ["/usr/bin/python3", "/usr/local/bin/python3", "/opt/homebrew/bin/python3"].find((p) =>
    fs.existsSync(p),
  );
  /**
   * `answers` (Python): what each call gives, in order — a list of `(start, end, text, score)` or an exception. Returns
   * the report (parsed: it is JSON) and the options of every call.
   */
  function program(answersPy: string, job: { language: string | null; again?: [number, number][] }) {
    const dir = tmp();
    const lib = path.join(dir, "packages", "mlx_audio", "stt");
    fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(dir, "packages", "mlx_audio", "__init__.py"), "");
    fs.writeFileSync(
      path.join(lib, "__init__.py"),
      [
        "import json",
        "nan, inf = float('nan'), float('inf')",
        `ANSWERS = ${answersPy}`,
        `CALLS = ${JSON.stringify(path.join(dir, "calls.jsonl"))}`,
        "class Out: pass",
        "class Model:",
        "    n = 0",
        "    def generate(self, wav, **options):",
        "        with open(CALLS, 'a') as f: f.write(json.dumps(options) + '\\n')",
        "        a = ANSWERS[self.n]; self.n += 1",
        "        if isinstance(a, BaseException): raise a",
        "        o = Out(); o.language = options['language'] or 'ko'",
        "        o.segments = [dict(start=s, end=e, text=t, avg_logprob=p) for s, e, t, p in a]",
        "        return o",
        "def load(path): return Model()",
      ].join("\n"),
    );
    const out = execFileSync(py!, ["-I", "-S", "-B", path.join(AUDIO_DIR, "transcribe.py")], {
      input: JSON.stringify({
        packages: path.join(dir, "packages"),
        models: { stt: "stt", diarizer: "d" },
        wav: "x.wav",
        diarize: false,
        stt: true,
        fileBytes: 1 << 20,
        ...job,
      }),
      encoding: "utf8",
    });
    const calls = fs.readFileSync(path.join(dir, "calls.jsonl"), "utf8").trim().split("\n");
    return {
      stt: (JSON.parse(out) as { stt: Record<string, unknown> }).stt,
      calls: calls.map((l) => JSON.parse(l) as Record<string, unknown>),
    };
  }
  const WHOLE = "[(0, 8, '먼저 말합니다.', -3.0)]";
  const whole = [seg(0, 8, "먼저 말합니다.")];
  const today = { task: "transcribe", verbose: null, condition_on_previous_text: false };

  it.skipIf(!py)(
    "C1-4: each word by itself at temperature 0, in the language found in the whole when none was given",
    () => {
      for (const language of [null, "en"]) {
        const r = program(`[${WHOLE}, [(10.9, 12, ' 네. ', -0.4)], []]`, {
          language,
          again: [
            [10.7, 12.1],
            [20, 21.5],
          ],
        });
        const found = language ?? "ko";
        expect(r.calls).toEqual([
          { language, ...today },
          { language: found, ...today, clip_timestamps: [10.7, 12.1], temperature: 0 },
          { language: found, ...today, clip_timestamps: [20, 21.5], temperature: 0 },
        ]);
        expect(r.stt).toEqual({
          ok: true,
          segments: whole,
          language: found,
          again: [[seg(10.9, 12, "네.")], []],
        });
      }
    },
  );

  it.skipIf(!py)("C4-1: without `again` one call with today's options, and today's report", () => {
    const r = program(`[${WHOLE}]`, { language: "ko" });
    expect(r.calls).toEqual([{ language: "ko", ...today }]);
    expect(r.stt).toEqual({ ok: true, segments: whole, language: "ko" });
  });

  it.skipIf(!py)(
    "C3-3: a score under −1.0, or a score or time that is no number, loses that word only; no score in the report; each answer in its place",
    () => {
      const bad = ["-1.01", "None", "nan", "inf", "-inf", "'x'"].map((p) => `[(1, 2, '틀림', ${p})]`);
      const parts = [...bad, "[(nan, 2, '틀림', -0.1)]", "[(1, inf, '틀림', -0.1)]"];
      const r = program(
        `[${[WHOLE, "[(3, 4, '아니요.', -1.0)]", ...parts, "[(5, 6, '네.', -0.2)]"].join(", ")}]`,
        {
          language: "ko",
          again: Array.from({ length: 10 }, (_, i): [number, number] => [i, i + 1]),
        },
      );
      expect(r.stt).toEqual({
        ok: true,
        segments: whole,
        language: "ko",
        again: [[seg(3, 4, "아니요.")], ...parts.map(() => []), [seg(5, 6, "네.")]],
      });
    },
  );

  it.skipIf(!py)(
    "C3-3: a score, a time or a text of another type (a boolean, a number in quotes, none) loses that word only",
    () => {
      const parts = [
        ...["True", "'-0.1'", "[-0.1]"].map((p) => `[(1, 2, '틀림', ${p})]`),
        ...["True", "'1'", "None"].flatMap((x) => [`[(${x}, 2, '틀림', -0.1)]`, `[(0, ${x}, '틀림', -0.1)]`]),
        ...["None", "7", "True", "['틀림']"].map((x) => `[(1, 2, ${x}, -0.1)]`),
      ];
      const r = program(`[${[WHOLE, ...parts, "[(5, 6, '네.', -0.2)]"].join(", ")}]`, {
        language: "ko",
        again: [...parts, ""].map((_, i): [number, number] => [i, i + 1]),
      });
      const again = [...parts.map(() => []), [seg(5, 6, "네.")]];
      expect(r.stt).toEqual({ ok: true, segments: whole, language: "ko", again });
      // The whole's own segments: taken as before, whatever their types.
      const odd = program("[[('0', 8, None, True)]]", { language: "ko" });
      expect(odd.stt).toEqual({ ok: true, segments: [seg(0, 8, "None")], language: "ko" });
    },
  );

  it.skipIf(!py)(
    "C5-2: a word's own call ends the program (SystemExit): the whole's words stand; an interrupt is not swallowed",
    () => {
      const again: [number, number][] = [
        [10, 11],
        [20, 21],
      ];
      const word = "[(10, 11, '네.', -0.1)]";
      for (const calls of [`SystemExit(1), ${word}`, `${word}, SystemExit()`])
        expect(program(`[${WHOLE}, ${calls}]`, { language: "ko", again }).stt, calls).toEqual({
          ok: true,
          segments: whole,
          language: "ko",
        });
      for (const [calls, error] of [
        [`${WHOLE}, KeyboardInterrupt()`, "KeyboardInterrupt"],
        ["SystemExit(1)", "SystemExit"],
      ])
        expect(program(`[${calls}]`, { language: "ko", again }).stt).toEqual({ ok: false, error });
    },
  );

  it.skipIf(!py)(
    "C5-2: a word's own call fails: the whole's words stand, no answer for any word; the whole's own failure is one",
    () => {
      const again: [number, number][] = [
        [10, 11],
        [20, 21],
      ];
      const r = program(`[${WHOLE}, [(10, 11, '네.', -0.1)], RuntimeError('x')]`, { language: "ko", again });
      expect(r.stt).toEqual({ ok: true, segments: whole, language: "ko" });
      expect(program("[RuntimeError('x')]", { language: "ko", again }).stt).toEqual({
        ok: false,
        error: "RuntimeError",
      });
    },
  );
});

describe("#465 a short word, through the service", () => {
  it("C1-2: asked about by itself, transcribed again and put in at its time; the unit's own words as they were", async () => {
    const r = await run({ again: NE });
    expect(r.asked).toHaveLength(2);
    expect(r.jobs).toHaveLength(1);
    const [a] = aloneIn(s16(sound()));
    expect(r.jobs[0]!.again).toEqual([[a!.from / RATE, a!.to / RATE]]);
    expect(a!.from / RATE).toBeCloseTo(10.7, 1);
    expect(a!.to / RATE).toBeCloseTo(12.1, 1);
    // C2-1: the whole's text, times and order stand; the word before the first segment that starts later.
    expect(r.said).toEqual([TODAY[0], ["네.", 10_900, 12_000], TODAY[1]]);
    expect(rows(r.t, r.id)).toEqual([["done", null]]);
    expect(scratch(r.t)).toEqual([]);
  });

  /** 30 s with a quiet 0.4 s at 26.9–27.3 s, where it is cut; `x` from its start, `tail` from 27.4 s. */
  const piece30 = (x: Float64Array, tail: Float64Array) =>
    cat(mix(noise(26_900, -60, 7), x), silence(400), mix(noise(2700, -60, 8), cat(silence(100), tail)));

  it("C1-2: in a unit that begins with the tail of the piece before, the word's time is the meeting's", async () => {
    // Unit 2 begins at the cut of piece 1; a word 11 s into piece 2 (41 s of the meeting) after 3 s of quiet.
    const one = piece30(talk(26_000, -20), talk(2600, -20));
    const two = piece30(
      cat(talk(8000, -20), silence(3000), talk(600, -25), silence(3000), talk(12_000, -20)),
      silence(0),
    );
    const r = rig(
      (_n, _signal, s) => ({ ok: true, turns: turns([0, s]) }),
      async (job, n) => {
        if (n === 1 || !job.again) return { ok: true, segments: [seg(0, 1, n === 1 ? "앞말" : "뒷말")] };
        const [from, to] = job.again[0]!;
        return {
          ok: true,
          segments: [seg(0, 1, n === 1 ? "앞말" : "뒷말")],
          again: [[seg(from + 0.3, to - 0.5, "네.")]],
        };
      },
    );
    const t = await start({ speech: "production", runner: r.fake });
    const m = await t.create();
    await t.upload(m, 1, pieceOf(one));
    await t.upload(m, 2, pieceOf(two));
    await t.idle();
    expect(r.jobs).toHaveLength(2);
    expect(r.jobs.map((j) => j.again?.length)).toEqual([undefined, 1]);
    const got = await said(t, m.conversation.id);
    const unitStart = t.app.meetings!.pieces(m.conversation.id)[1]!.unitStartMs!;
    expect(unitStart).toBeGreaterThan(26_900);
    expect(unitStart).toBeLessThan(27_300);
    expect(got.map((s) => s[0])).toEqual(["앞말", "뒷말", "네."]);
    expect(got[1]![1]).toBe(unitStart);
    // 41.0–41.6 s in the recording, to a syllable's soft edges.
    expect(Math.abs((got[2]![1] as number) - 41_000)).toBeLessThan(100);
    expect(Math.abs((got[2]![2] as number) - 41_600)).toBeLessThan(150);
  });

  it("a word after the part the check sends is in today's own question: no second one", async () => {
    // Everything faint: the check finds nothing, the model hears the talk and the word in its one question.
    const faint = mix(
      noise(26_000, -75, 4),
      cat(talk(8000, -55), silence(3000), talk(600, -55), silence(3400), talk(8000, -55), silence(3000)),
    );
    expect(speechInput(s16(faint))).toBeUndefined();
    const r = await run({
      pcm: faint,
      again: NE,
      look: () => ({ ok: true, turns: turns([0, 7.9], [11, 11.6], [15, 22.9]) }),
    });
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]!.equals(restOf(s16(faint), 0)!)).toBe(true);
    expect(r.texts).toEqual([OWN[0]!.text, "네.", OWN[1]!.text]);
  });

  describe("C1-3: the last word of a meeting", () => {
    const own = [seg(0, 9, "마지막 안건입니다.")];
    /** Talk to 9 s, the last word at `word` s, quiet to 15 s; an exact silence of 0.4 s at `dip` s: the cut. */
    const ending = (word: number, dip: number) => {
      const x = mix(
        noise(15_000, -60, 5),
        cat(
          talk(9000, -20),
          silence(word * 1000 - 9000),
          talk(600, -25),
          silence(15_000 - word * 1000 - 600),
        ),
      );
      return x.fill(0, ms(dip * 1000), ms(dip * 1000 + 400));
    };
    const end = async (word: number, dip: number, early: boolean) => {
      const r = rig(
        () => ({ ok: true, turns: turns([word, word + 0.6]) }),
        async (job, n) =>
          n === 1
            ? { ok: true, segments: own, ...(job.again ? { again: [[seg(word, word + 0.6, "네.")]] } : {}) }
            : { ok: true, segments: [seg(0, 1, "꼬리 말")] },
      );
      const t = await start({ speech: "production", runner: r.fake });
      const m = await t.create();
      if (early) await t.finish(m, 1);
      await t.upload(m, 1, pieceOf(ending(word, dip)));
      if (!early) {
        await t.idle();
        await t.finish(m, 1);
      }
      await t.idle();
      return { ...r, said: await said(t, m.conversation.id) };
    };

    it("said before 회의 종료 reached the last piece: in its one unit", async () => {
      const r = await end(12.2, 14, true);
      expect(r.jobs.map((j) => j.again?.length)).toEqual([1]);
      expect(r.said).toEqual([
        [own[0]!.text, 0, 9000],
        ["네.", 12_200, 12_800],
      ]);
    });

    it("after the piece was worked on, before its cut: in the cut unit; the quiet tail is not sent", async () => {
      const r = await end(12.2, 14, false);
      expect(r.jobs.map((j) => j.again?.length)).toEqual([1]);
      expect(secs(r.sent[0]!)).toBeLessThan(14.4);
      expect(r.said).toEqual([
        [own[0]!.text, 0, 9000],
        ["네.", 12_200, 12_800],
      ]);
    });

    it("after the piece was worked on, past its cut: in the tail, whose request is today's", async () => {
      const r = await end(13, 12.1, false);
      expect(r.jobs).toHaveLength(2);
      expect(r.jobs.map((j) => "again" in j)).toEqual([false, false]);
      expect(Object.keys(r.jobs[1]!).sort()).toEqual(["env", "language", "threshold", "wav", "workdir"]);
      // The tail from the cut (12.2 s, the middle of the first quiet 0.2 s): as the check sends it, and its one question at most.
      const tail = s16(ending(13, 12.1)).subarray(12.2 * RATE * 2);
      const sure = speechInput(tail)!.speech.keep;
      expect(r.sent[1]!.equals(tail.subarray(0, sure * 2))).toBe(true);
      expect(r.said).toEqual([
        [own[0]!.text, 0, 9000],
        ["꼬리 말", 12_200, 13_200],
      ]);
    });
  });

  it("C2-1: the unit's own segments as they are, whatever their order; each word before the first that starts later", async () => {
    const three = mix(
      noise(26_000, -75, 4),
      cat(
        talk(6000, -20),
        silence(2500),
        talk(500, -25),
        silence(2500),
        talk(500, -25),
        silence(2000),
        talk(6000, -20),
        silence(2500),
        talk(500, -25),
        silence(3000),
      ),
    );
    const own = [seg(14, 17, "셋째"), seg(0, 6, "첫째"), seg(17, 20, "넷째"), seg(2, 5, "둘째")];
    const word = [
      [seg(8.4, 9, "네.")],
      [seg(11.4, 12, "아니요."), seg(12, 12.3, "네.")],
      [seg(22.4, 23, "좋아요.")],
    ];
    const look: Look = () => ({ ok: true, turns: turns([8.5, 9], [11.5, 12], [22.5, 23]) });
    const r = await run({ pcm: three, own, again: word, look });
    expect(r.jobs[0]!.again).toHaveLength(3);
    expect(r.said.map((s) => [s[0], (s[1] as number) / 1000])).toEqual([
      ["네.", 8.4],
      ["아니요.", 11.4],
      ["네.", 12],
      ["셋째", 14],
      ["첫째", 0],
      ["넷째", 17],
      ["둘째", 2],
      ["좋아요.", 22.4],
    ]);
  });

  it("C2-1: a sentence running over the word and on to the next talk stays whole, the word after it", async () => {
    const own = [seg(0, 22, "처음부터 이어진 한 문장"), seg(22, 23, "끝말")];
    expect((await run({ own, again: NE })).texts).toEqual([own[0]!.text, "네.", own[1]!.text]);
  });

  /** Steady noise; talk to 8 s, a word at 11 s, a voice the check misses 15–18 s, one as loud as the noise 19.5–22.5 s. */
  const buried = () =>
    mix(
      noise(26_000, -50, 6),
      cat(talk(8000, -20), silence(3000), talk(600, -20), silence(3400), talk(3000, -40), silence(8000)),
    );
  for (const loud of [false, true])
    it(`C2-3: ${loud ? "loud_room" : "usual"}: today's question, the sound sent and the unit's own words are those of a run without the word`, async () => {
      const unit = s16(buried());
      const sure = speechInput(unit)!.speech.keep;
      const heard = turns([15, 17.9], [19.5, 22.5]);
      const look: Look = (n) => ({ ok: true, turns: n === 1 ? heard : turns([11, 11.6]) });
      const keep = withVoices(unit, sure, heard, loud);
      // The two places send different parts here, both past the check's own.
      expect(sure).toBeLessThan(15 * RATE);
      expect(withVoices(unit, sure, heard, true)).toBeGreaterThan(withVoices(unit, sure, heard) + 4 * RATE);
      // The same unit with the word silenced before `sure`: no word is asked about, and what is sent is the same length.
      const none = await run({
        pcm: buried(),
        loud,
        look: (n) => (n === 1 ? { ok: true, turns: heard } : { ok: true, turns: [] }),
      });
      const r = await run({ pcm: buried(), loud, look, again: NE });
      for (const x of [none, r]) {
        expect(x.asked).toHaveLength(2);
        expect(x.asked[0]!.equals(restOf(unit, sure)!)).toBe(true);
        expect(x.sent).toHaveLength(1);
        expect(x.sent[0]!.equals(unit.subarray(0, keep * 2))).toBe(true);
      }
      expect(none.jobs[0]!.again).toBeUndefined();
      expect(none.said).toEqual(
        TODAY.map((s) => [s[0], s[1], Math.min(s[2] as number, Math.floor(keep / 16))]),
      );
      expect(r.said).toEqual([none.said[0], ["네.", 10_900, 12_000], none.said[1]]);
      // The word's own question: today's copy with the word's sound put back.
      const [a] = aloneIn(unit);
      const copy = Buffer.from(r.asked[0]!);
      unit.copy(copy, a!.from * 2, a!.from * 2, a!.to * 2);
      expect(r.asked[1]!.equals(copy)).toBe(true);
    });

  it("C2-3, C5-1: a second word past the check's part: only if today's question heard it; its own question failed: neither", async () => {
    // A word at 6.5 s, inside the check's part (to 14 s); a faint one at 16.5 s, after it.
    const pcm = mix(
      noise(20_000, -75, 4),
      cat(talk(4000, -20), silence(2500), talk(500, -25), silence(2500), talk(4000, -20), silence(3000)),
      cat(silence(16_500), talk(500, -55), silence(3000)),
    );
    expect(aloneIn(s16(pcm))).toHaveLength(2);
    expect(speechInput(s16(pcm))!.speech.keep / RATE).toBeCloseTo(14, 0);
    const both = turns([6.5, 7], [16.5, 17]);
    const ask = async (first: SpeakerTurn[], second: Asked) => {
      const r = await run({ pcm, again: NE, look: (n) => (n === 1 ? { ok: true, turns: first } : second) });
      expect(r.asked).toHaveLength(2);
      return [r.jobs[0]!.again?.length ?? 0, Math.round(secs(r.sent[0]!))];
    };
    expect(await ask([], { ok: true, turns: both })).toEqual([1, 14]);
    expect(await ask(turns([16.5, 17]), { ok: true, turns: both })).toEqual([2, 18]);
    expect(await ask(turns([16.5, 17]), { ok: false, code: "audio_failed" })).toEqual([0, 18]);
  });

  it("C3-1: a sound the speaker model takes for no voice is not transcribed by itself", async () => {
    for (const second of [[], turns([15, 22.9]), turns([11, 11.05])]) {
      const look: Look = (n) => ({ ok: true, turns: n === 1 ? turns([15, 22.9]) : second });
      const r = await run({ again: NE, look });
      expect(r.asked).toHaveLength(2);
      expect("again" in r.jobs[0]!).toBe(false);
      expect(r.said).toEqual(TODAY);
    }
  });

  it("C3-1: a voice only beside the clear sound, or in less than 0.1 s of it, is not transcribed by itself; 0.1 s is", async () => {
    const [a] = aloneIn(s16(sound()));
    const [from, start, end, to] = [a!.from, a!.start, a!.end, a!.to].map((n) => n / RATE) as [
      number,
      number,
      number,
      number,
    ];
    const cases: [number, number, boolean][] = [
      [from, start, false],
      [end, to, false],
      [from, start + 0.09, false],
      [end - 0.09, to, false],
      [from, start + 0.11, true],
      [end - 0.11, to, true],
    ];
    for (const [x, y, heard] of cases) {
      const look: Look = (n) => ({ ok: true, turns: n === 1 ? turns([15, 22.9]) : turns([x, y]) });
      const r = await run({ again: NE, look });
      expect(r.asked).toHaveLength(2);
      expect("again" in r.jobs[0]!, `${x}–${y}`).toBe(heard);
      expect(r.said, `${x}–${y}`).toEqual(heard ? [TODAY[0], ["네.", 10_900, 12_000], TODAY[1]] : TODAY);
    }
  });

  it("C3-1: exactly 0.1 s of the clear sound is enough where the time in samples is no whole number: at its start and at its end", async () => {
    const own = [seg(0, 12, "먼저 말합니다."), seg(19, 24, "멀리서 말합니다.")];
    /** A word at `at` ms, between talk to 12 s and far talk at 19–24 s. */
    const wordAt = (at: number) =>
      mix(
        noise(26_000, -75, 4),
        cat(talk(12_000, -20), silence(at - 12_000), talk(600, -25), silence(18_400 - at), talk(5000, -60)),
      );
    // Voices that end 0.09, 0.1 and 0.11 s after the clear sound begins; that begin so long before it ends.
    for (const [at, side, times] of [
      [15_960, "start", [16.05, 16.06, 16.07]],
      [15_760, "end", [16.27, 16.26, 16.25]],
    ] as const) {
      const [a] = aloneIn(s16(wordAt(at)));
      const edge = side === "start" ? a!.start : a!.end;
      expect(times.map((t) => Math.round(Math.abs(t * RATE - edge)))).toEqual([1440, 1600, 1760]);
      // The case itself: as a real number the overlap falls short of 0.1 s.
      expect(side === "start" ? times[1] * RATE - edge : edge - times[1] * RATE).toBeLessThan(1600);
      const answer = [[seg(a!.start / RATE, a!.end / RATE, "네.")]];
      for (const [i, t] of times.entries()) {
        const voice = side === "start" ? turns([a!.from / RATE, t]) : turns([t, a!.to / RATE]);
        const look: Look = (n) => ({ ok: true, turns: n === 1 ? turns([19, 23.9]) : voice });
        const r = await run({ pcm: wordAt(at), own, again: answer, look });
        expect(r.asked).toHaveLength(2);
        expect("again" in r.jobs[0]!, `${side} ${t}`).toBe(i > 0);
        expect(r.texts, `${side} ${t}`).toEqual([own[0]!.text, ...(i > 0 ? ["네."] : []), own[1]!.text]);
      }
    }
  });

  it("C3-2: marks alone, one with a variation selector (U+FE0F) or an emoji, are not stored", async () => {
    for (const text of [`‼${String.fromCodePoint(0xfe0f)}`, "👍"])
      expect((await run({ again: [[seg(10.9, 12, text)]] })).said, text).toEqual(TODAY);
  });

  it("C2-1, C3-2: a word the unit already has, or known invented phrases, is not added", async () => {
    const has = [OWN[0]!, seg(11, 11.6, "아니요."), OWN[1]!];
    expect((await run({ own: has, again: NE })).texts).toEqual(has.map((s) => s.text));
    expect((await run({ again: [[seg(10.9, 12, "시청해 주셔서 감사합니다.")]] })).said).toEqual(TODAY);
  });

  it("C5-1: the word's own question fails, throws or answers more than 20 ms past the unit's end: today's words, the meeting goes on", async () => {
    const seconds: [string, () => Asked][] = [
      ["fail", () => ({ ok: false, code: "audio_failed" })],
      [
        "throw",
        () => {
          throw new Error("boom");
        },
      ],
      ["past", () => ({ ok: true, turns: turns([11, 11.6], [20, 26.021]) })],
    ];
    for (const [name, second] of seconds) {
      const r = await run({ again: NE, look: (n) => (n === 1 ? LOOK(1, undefined, 26) : second()) });
      expect(r.asked, name).toHaveLength(2);
      expect("again" in r.jobs[0]!, name).toBe(false);
      expect(secs(r.sent[0]!), name).toBeCloseTo(23.4, 1);
      expect(r.said, name).toEqual(TODAY);
      expect(rows(r.t, r.id), name).toEqual([["done", null]]);
      expect(scratch(r.t), name).toEqual([]);
      expect(r.t.app.meetings!.view(r.id)!.errorCode, name).toBeNull();
    }
    const r = await run({
      again: NE,
      look: (n) => (n === 1 ? LOOK(1, undefined, 26) : { ok: true, turns: turns([11, 11.6], [20, 26.02]) }),
    });
    expect(r.texts).toEqual([OWN[0]!.text, "네.", OWN[1]!.text]);
  });

  it("C5-1: exactly 20 ms past the unit's end is let by where the time in samples is no whole number; the sound sent stays", async () => {
    // Talk to 8 s, a word at 11–11.6 s, faint sound the first question is about at 13.6–15.6 s, quiet to 16.26 s.
    const pcm = mix(
      noise(16_260, -75, 4),
      cat(talk(8000, -20), silence(3000), talk(600, -25), silence(2000), talk(2000, -60), silence(660)),
    );
    // The case itself: as a real number the time is past the 20 ms.
    expect(16.28 * RATE).toBeGreaterThan(s16(pcm).length / 2 + 320);
    const own = [OWN[0]!];
    const sounds: Buffer[] = [];
    for (const [end, heard] of [
      [16.279, true],
      [16.28, true],
      [16.281, false],
    ] as const) {
      const look: Look = (n) => ({ ok: true, turns: n === 1 ? [] : turns([11, 11.6], [15, end]) });
      const r = await run({ pcm, own, again: NE, look });
      expect(r.asked).toHaveLength(2);
      expect("again" in r.jobs[0]!, `${end}`).toBe(heard);
      expect(r.texts, `${end}`).toEqual([own[0]!.text, ...(heard ? ["네."] : [])]);
      expect(rows(r.t, r.id), `${end}`).toEqual([["done", null]]);
      sounds.push(r.sent[0]!);
    }
    expect(sounds.every((x) => x.equals(sounds[0]!))).toBe(true);
  });
});

describe("#465 the job and the answer through the app's own runner", () => {
  /** The app's runner over a program that never runs: its stdin is kept, its report is `stt`. */
  function programmed(stt: (job: Record<string, unknown>) => unknown) {
    const inputs: Record<string, unknown>[] = [];
    const real = sandboxedAudioRunner({
      run: async (o) => {
        const job = JSON.parse(o.stdin!) as Record<string, unknown>;
        inputs.push(job);
        const stdout = JSON.stringify({ diarization: null, stt: stt(job) });
        return { stdout, stderr: "", code: 0, signal: null, killed: null, truncated: false } as never;
      },
    });
    return { real, inputs };
  }
  const meetingOf = async (stt: (job: Record<string, unknown>) => unknown, pcm: Float64Array) => {
    const p = programmed(stt);
    const r = rig(LOOK, (job, _n, signal) => p.real.transcribe(job, signal));
    const t = await start({ speech: "production", runner: r.fake });
    const m = await t.create();
    await t.finish(m, 1);
    await t.upload(m, 1, pieceOf(pcm));
    await t.idle();
    return { inputs: p.inputs, said: await said(t, m.conversation.id), row: rows(t, m.conversation.id)[0] };
  };
  const ok = { ok: true, segments: OWN, language: "ko" };

  it("C5-3: an answer for the words of the wrong shape, or not one for each: the whole's words are stored alone", async () => {
    const good = await meetingOf(() => ({ ...ok, again: NE }), sound());
    expect(good.said.map((s) => s[0])).toEqual([OWN[0]!.text, "네.", OWN[1]!.text]);
    expect((good.inputs[0]!.again as unknown[]).length).toBe(1);
    const bad: unknown[] = [
      "x",
      null,
      7,
      {},
      [NE[0], NE[0]],
      [],
      [null],
      [[{ start: 10.9, text: "네." }]],
      [[{ start: "10", end: 12, text: "네." }]],
    ];
    for (const again of bad) {
      const r = await meetingOf(() => ({ ...ok, again }), sound());
      expect(r.said, JSON.stringify(again)).toEqual(TODAY);
      expect(r.row).toEqual(["done", null]);
    }
    expect((await meetingOf(() => ok, sound())).said).toEqual(TODAY);
  });

  const JOB = [
    "diarize",
    "fileBytes",
    "language",
    "mergeGap",
    "minDuration",
    "models",
    "packages",
    "stt",
    "threshold",
    "wav",
  ];

  it("C4-1: a unit without such a word is asked for exactly as today", async () => {
    const r = await meetingOf(() => ok, mix(noise(12_000, -75, 4), talk(12_000, -20)));
    expect(r.inputs).toHaveLength(1);
    expect(Object.keys(r.inputs[0]!).sort()).toEqual(JOB);
  });

  it("C4-1: a file's transcription is asked for exactly as today", async () => {
    const p = programmed(() => ok);
    const runner: AudioRunner = {
      ...scripted().runner,
      async convert(job) {
        const wav = path.join(job.workdir, "audio.wav");
        fs.writeFileSync(wav, "x");
        return { ok: true, wav, seconds: 26 };
      },
      diarize: async () => ({ ok: true, turns: turns([0, 23]) }),
      transcribe: (job, signal) => p.real.transcribe(job, signal),
    };
    const t = await start({ app: { audio: { runner, state: AVAILABLE } } });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const up = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/files`,
      headers: {
        ...WRITE,
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": "a.m4a",
        "x-upload-id": crypto.randomUUID(),
      },
      payload: Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]),
        Buffer.from("ftypM4A ", "latin1"),
        Buffer.alloc(512),
      ]),
    });
    expect(up.statusCode, up.body).toBe(201);
    const file = up.json<UploadedFile>();
    const send = async (payload: Record<string, unknown>) => {
      const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/messages`, payload);
      expect(r.statusCode, r.body).toBe(201);
      const { run: x } = r.json<{ run: { id: string } }>();
      await vi.waitFor(() => expect(t.app.runs!.get(x.id)!.endedAt).not.toBeNull(), { timeout: 20_000 });
    };
    await send({ text: "녹음", fileIds: [file.id] });
    await send({ text: `/audio ${file.id}` });
    expect(p.inputs).toHaveLength(1);
    expect(Object.keys(p.inputs[0]!).sort()).toEqual(JOB);
  });
});

describe("#465 a short word and the known secrets", () => {
  const VALUE = "abQ7zzSYNTHshortword465";
  knownSecrets.add(VALUE);
  const parted = (n: number) => [
    seg(0, 8, `말해요 ${VALUE.slice(0, n)}`),
    seg(15, 23, `${VALUE.slice(n)} 끝`),
  ];

  it("C4-2: a value across the word's place, or only its first letter before it: nothing added, masked as today", async () => {
    for (const n of [1, 4, 12]) {
      const today = await run({ own: parted(n) });
      const r = await run({ own: parted(n), again: NE });
      expect(r.jobs[0]!.again).toHaveLength(1);
      expect(r.said).toEqual(today.said);
      expect(r.texts.join("")).toBe("말해요 [숨김] 끝");
    }
    // Only its first letter, the rest never said: what may still come is not known when the word would go in.
    const own = [seg(0, 8, `말해요 ${VALUE[0]}`)];
    expect((await run({ own, again: NE })).texts).toEqual((await run({ own })).texts);
    // Something else: the word goes in.
    expect((await run({ own: [seg(0, 8, "말해요 큐")], again: NE })).texts).toEqual(["말해요 큐", "네."]);
  });

  it("C4-2: one place of two is not safe: neither word is added", async () => {
    const pcm = mix(
      noise(26_000, -75, 4),
      cat(
        talk(6000, -20),
        silence(2500),
        talk(500, -25),
        silence(2500),
        talk(6000, -20),
        silence(2500),
        talk(500, -25),
        silence(5500),
      ),
    );
    const look: Look = () => ({ ok: true, turns: turns([8.5, 9], [20, 20.5]) });
    const again = [[seg(8.4, 9, "네.")], [seg(19.9, 20.5, "네.")]];
    const own = [seg(0, 6, "첫 안건"), seg(11.5, 17.5, `다음 ${VALUE.slice(0, 1)}`)];
    const r = await run({ pcm, look, again, own });
    expect(r.jobs[0]!.again).toHaveLength(2);
    expect(r.texts).toEqual(own.map((s) => s.text));
    const free = [own[0]!, seg(11.5, 17.5, "다음")];
    expect((await run({ pcm, look, again, own: free })).texts).toEqual(["첫 안건", "네.", "다음", "네."]);
  });

  /** Piece 1 says `first`; piece 2, a last one, begins with quiet and a word, then says `second`. */
  const across = async (first: string, second: string, word: string | undefined) => {
    const r = rig(
      (_n, _signal, s) => ({ ok: true, turns: turns([0, s]) }),
      async (job, n) => {
        if (n === 1) return { ok: true, segments: [seg(0, 8, first)] };
        const again = job.again?.map(([a, b]) => (word ? [seg(a + 0.3, b - 0.5, word)] : []));
        return { ok: true, segments: [seg(10, 18, second)], ...(again ? { again } : {}) };
      },
    );
    const t = await start({ speech: "production", runner: r.fake });
    const m = await t.create();
    const one = mix(noise(12_000, -75, 1), talk(8000, -20)).fill(0, ms(11_000), ms(11_400));
    await t.upload(m, 1, pieceOf(one));
    await t.idle();
    await t.finish(m, 2);
    const two = cat(silence(3000), talk(600, -25), silence(5000), talk(8000, -20), silence(1000));
    await t.upload(m, 2, pieceOf(mix(noise(17_600, -75, 2), two)));
    await t.idle();
    expect(r.jobs[1]!.again).toHaveLength(1);
    return texts(t, m.conversation.id);
  };

  it("C4-2: the words held from the piece before count: a value begun there keeps the word out", async () => {
    for (const n of [1, 6]) {
      const [first, second] = [`말해요 ${VALUE.slice(0, n)}`, `${VALUE.slice(n)} 끝`];
      const got = await across(first, second, "네.");
      expect(got).toEqual(await across(first, second, undefined));
      expect(got.join("")).toBe("말해요 [숨김] 끝");
    }
    expect(await across("말해요", "끝", "네.")).toEqual(["말해요", "네.", "끝"]);
  });

  it("C4-3: a value in the word itself, or completed by it with the words around it, is masked", async () => {
    const whole = await run({ again: [[seg(10.9, 12, VALUE)]] });
    expect(whole.texts).toEqual([OWN[0]!.text, "[숨김]", OWN[1]!.text]);
    const own = [OWN[0]!, seg(15, 23, `${VALUE.slice(6)} 끝`)];
    const r = await run({ own, again: [[seg(10.9, 12, VALUE.slice(0, 6))]] });
    expect(r.texts.join("|")).toBe(`${OWN[0]!.text}|[숨김]| 끝`);
    for (const x of [whole, r]) {
      expect(JSON.stringify(x.t.app.meetings!.pieces(x.id))).not.toContain(VALUE.slice(6));
      expect(JSON.stringify(await x.t.transcript(x.id))).not.toContain(VALUE.slice(6));
    }
  });
});

describe("#465 a stop while a short word is looked for", () => {
  /** The word's own question (`ask`), or Whisper's call with the word in it (`words`), held until let go or stopped. */
  async function during(what: "ask" | "words", o: { stepTimeoutMs?: number; deaf?: boolean } = {}) {
    let seen!: () => void;
    const reached = new Promise<void>((r) => (seen = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const hold = async (signal: AbortSignal | undefined) => {
      seen();
      const aborted = new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
      await Promise.race([held, ...(o.deaf ? [] : [aborted])]);
    };
    const r = rig(
      async (n, signal) => {
        if (n === 2 && what === "ask") await hold(signal);
        return LOOK(n, signal, 26);
      },
      async (job, n, signal) => {
        if (what === "words") await hold(signal);
        return answers(OWN, NE)(job, n, signal);
      },
    );
    const t = await start({
      speech: "production",
      runner: r.fake,
      ...(o.stepTimeoutMs ? { limits: { stepTimeoutMs: o.stepTimeoutMs } } : {}),
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.finish(m, 1);
    await t.upload(m, 1, pieceOf(sound()));
    await reached;
    return { t, r, id, release };
  }
  const stopBy = async (how: "stop" | "delete" | "switch", t: App, id: string) => {
    if (how === "stop") await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {});
    else if (how === "delete") await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
    else t.app.meetings!.setEnabled(false);
  };
  const allow = async (t: App, skills: string[]) => {
    const url = `/api/admin/users/${t.f.users.owner.id}/skills`;
    expect((await t.api(t.f.cookies.admin, "PUT", url, { skills })).statusCode).toBe(200);
  };
  const nothingKept = (t: App, id: string) => {
    expect(scratch(t)).toEqual([]);
    expect(t.app.meetings!.pieces(id).flatMap((p) => p.segments ?? [])).toEqual([]);
  };

  for (const what of ["ask", "words"] as const)
    it(`held at ${what} and let go: the word is stored — what the cases below stop`, async () => {
      const { t, id, release } = await during(what);
      release();
      await t.idle();
      expect(await texts(t, id)).toEqual([OWN[0]!.text, "네.", OWN[1]!.text]);
    });

  for (const how of ["stop", "delete", "switch"] as const) {
    it(`C5-4: ${how} while the word is asked about: nothing transcribed, nothing stored`, async () => {
      const { t, r, id, release } = await during("ask");
      await stopBy(how, t, id);
      release();
      await t.idle();
      expect([r.asked.length, r.jobs.length]).toEqual([2, 0]);
      nothingKept(t, id);
    });

    it(`C5-4: ${how} right after today's question was answered: the word is not asked about`, async () => {
      const on = {} as { t: App; id: string };
      const r = rig(
        async (n) => {
          await stopBy(how, on.t, on.id);
          return LOOK(n, undefined, 26);
        },
        answers(OWN, NE),
      );
      const t = await start({ speech: "production", runner: r.fake });
      const m = await t.create();
      const id = m.conversation.id;
      Object.assign(on, { t, id });
      await t.finish(m, 1);
      await t.upload(m, 1, pieceOf(sound()));
      await t.idle();
      expect([r.asked.length, r.jobs.length]).toEqual([1, 0]);
      nothingKept(t, id);
    });

    it(`C5-5: ${how} while the word is transcribed: nothing stored, no step folder`, async () => {
      const { t, r, id, release } = await during("words");
      expect(r.jobs[0]!.again).toHaveLength(1);
      await stopBy(how, t, id);
      release();
      await t.idle();
      nothingKept(t, id);
      if (how === "delete") return expect(rows(t, id)).toEqual([]);
      if (how === "switch") t.app.meetings!.setEnabled(true);
      await t.idle();
      expect(r.jobs).toHaveLength(1);
      expect((await t.view(id)).status).toBe("stopped");
    });
  }

  it("C5-6: the permission taken back while the word is transcribed: nothing stored, and given again it does not go on", async () => {
    const { t, r, id, release } = await during("words");
    await allow(t, ["python-scratchpad"]);
    release();
    await t.idle();
    await allow(t, ["python-scratchpad", AUDIO_SKILL]);
    await t.idle();
    const v = t.app.meetings!.view(id)!;
    expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_not_allowed"]);
    expect(r.jobs).toHaveLength(1);
    nothingKept(t, id);
  });

  it("C5-7: the step's time runs out, or the program dies, while the word is transcribed: the meeting stops as today", async () => {
    const { t, id } = await during("words", { stepTimeoutMs: 3000 });
    await vi.waitFor(async () => expect((await t.view(id)).status).toBe("stopped"), { timeout: 15_000 });
    expect((await t.view(id)).errorCode).toBe("meeting_stt_failed");
    nothingKept(t, id);
    for (const died of [
      { code: 137, killed: null },
      { code: null, killed: "memory" },
    ]) {
      const real = sandboxedAudioRunner({
        run: async () => ({ stdout: "", stderr: "", signal: null, truncated: false, ...died }) as never,
      });
      const r = rig(LOOK, (job, _n, signal) => real.transcribe(job, signal));
      const u = await start({ speech: "production", runner: r.fake });
      const m = await u.create();
      await u.finish(m, 1);
      await u.upload(m, 1, pieceOf(sound()));
      await u.idle();
      expect(r.jobs[0]!.again).toHaveLength(1);
      const v = await u.view(m.conversation.id);
      expect([v.status, v.errorCode]).toEqual(["stopped", "meeting_stt_failed"]);
      nothingKept(u, m.conversation.id);
    }
  });
});
