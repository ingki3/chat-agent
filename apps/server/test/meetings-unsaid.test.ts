import fs from "node:fs";
import path from "node:path";
import { AUDIO_SKILL } from "@agentlee/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioRunner, ModelsJob, Segment, SpeakerTurn } from "../src/audio/runner.js";
import { bytesMs, RATE, readWavPcm } from "../src/meetings/pcm.js";
import { mostlyVoice, plausible, unsaid } from "../src/meetings/provisional.js";
import { mayAdd, mayInsert, maskStream, type Held } from "../src/meetings/redact.js";
import { knownSecrets, KnownSecrets } from "../src/secrets/known.js";
import { closers, scripted, start, WEBM_HEAD } from "./helpers/meeting-app.js";
import { cat, mix, noise, s16, silence, syllables } from "./helpers/synthetic-sound.js";

/**
 * #653 — speech Whisper's answer has no words for (it ended early, or jumped over some) is transcribed once more by
 * itself: the first such stretch of a piece's unit. Synthetic sound only, never played; fake models; the service's own
 * checks (`speech`, `unsaid`: "production").
 */
vi.setConfig({ testTimeout: 60_000 });
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

type App = Awaited<ReturnType<typeof start>>;
const seg = (start: number, end: number, text: string): Segment => ({ start, end, text });
const said = (start: number, end: number, text: string) => ({ start, end, text });
const turns = (...t: [number, number][]): SpeakerTurn[] =>
  t.map(([start, end]) => ({ speaker: 0, start, end }));
const talk = (lenMs: number, db: number) => syllables(lenMs, db, { syllableMs: 240, periodMs: 400 });
const secs = (b: Buffer) => b.length / 2 / RATE;
const scratch = (t: App) => {
  const dir = path.join(t.dataDir, "meeting-scratch");
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
};

/** 24 s of talk. */
const TALK = () => mix(noise(24_000, -75, 4), talk(24_000, -20));
const FIRST = seg(0, 4, "먼저 말합니다.");
const LAST = seg(18, 23.5, "끝으로 말합니다.");
/** What was said at 4–18 s, in the stretch's own time. */
const BACK = [
  seg(0.2, 6, "빠졌던 첫 문장을 여기에 다시 적습니다."),
  seg(6.5, 13.8, "빠졌던 다음 문장도 여기에 다시 적습니다."),
];

type Words = Awaited<ReturnType<AudioRunner["transcribe"]>>;
type Voices = Awaited<ReturnType<AudioRunner["diarize"]>>;
type Part = {
  own?: Segment[];
  language?: string;
  /** The answer for the short words of the unit (#465). */
  short?: Segment[][];
  voices?: (signal: AbortSignal | undefined, s: number) => Voices | Promise<Voices>;
  back?: (job: ModelsJob, signal: AbortSignal | undefined) => Words | Promise<Words>;
  /** The answers for the unit after it. */
  next?: { own: Segment[]; short: Segment[][] };
};
/** The models: the unit's words are `own`; a question about, and the words of, the stretch are `voices` and `back`. */
function rig(o: Part) {
  const jobs: { name: string; job: ModelsJob; pcm: Buffer }[] = [];
  const asked: { name: string; pcm: Buffer }[] = [];
  /** Every question to the speaker model, the live window's too: the file, its sound, and all it was asked with. */
  const heard: { name: string; pcm: Buffer; how: object }[] = [];
  const { runner } = scripted();
  let transcribed = false;
  const fake: AudioRunner = {
    ...runner,
    async transcribe(job, signal) {
      const name = path.basename(job.wav);
      jobs.push({ name, job, pcm: readWavPcm(job.wav)! });
      if (name === "unsaid.wav")
        return o.back ? o.back(job, signal) : { ok: true, segments: [], again: [BACK] };
      const u = transcribed && o.next ? o.next : { own: o.own ?? [FIRST, LAST], short: o.short };
      transcribed = true;
      return {
        ok: true,
        segments: u.own,
        ...(o.language ? { language: o.language } : {}),
        ...(job.again && u.short ? { again: u.short } : {}),
      };
    },
    async diarize(job, signal) {
      const pcm = readWavPcm(job.wav)!;
      const file = path.basename(job.wav);
      const check = file === "check.wav";
      const how = Object.fromEntries(
        Object.entries(job).filter(([k]) => !["env", "workdir", "wav"].includes(k)),
      );
      heard.push({ name: check ? (transcribed ? "stretch" : "unit") : file, pcm, how });
      if (!check) return { ok: true, turns: [] };
      asked.push({ name: transcribed ? "stretch" : "unit", pcm });
      if (!transcribed) return { ok: true, turns: turns([0, secs(pcm)]) };
      return o.voices ? o.voices(signal, secs(pcm)) : { ok: true, turns: turns([0, secs(pcm)]) };
    },
  };
  return { fake, jobs, asked, heard, stretches: () => jobs.filter((j) => j.name === "unsaid.wav") };
}
async function run(
  o: Part & {
    pcm?: Float64Array | Buffer;
    /** The piece after it. */
    pcm2?: Float64Array;
    off?: boolean;
    limits?: Record<string, number>;
    lang?: string;
  } = {},
) {
  const r = rig(o);
  const t = await start({
    speech: "production",
    ...(o.off ? {} : { unsaid: "production" as const }),
    runner: r.fake,
    ...(o.limits ? { limits: o.limits } : {}),
  });
  const m = await t.create();
  const id = m.conversation.id;
  await t.finish(m, o.pcm2 ? 2 : 1);
  const pcm = o.pcm ?? TALK();
  await t.upload(m, 1, Buffer.concat([WEBM_HEAD, Buffer.isBuffer(pcm) ? pcm : s16(pcm)]));
  await t.idle();
  if (o.pcm2) {
    await t.upload(m, 2, Buffer.concat([WEBM_HEAD, s16(o.pcm2)]));
    await t.idle();
  }
  const segments = await t.segments(id);
  return { ...r, t, id, texts: segments.map((s) => s.text), segments };
}
const TODAY = [FIRST.text, LAST.text];
const WITH = [FIRST.text, BACK[0]!.text, BACK[1]!.text, LAST.text];

describe("#653 unsaid: the first stretch of speech with no words", () => {
  const pcm = s16(TALK());
  it("ended early, jumped over some, before the first words: whole milliseconds, the first one only", () => {
    expect(unsaid(pcm, [said(0, 4000, "먼저")])).toEqual({ from: 4000, to: 24_000 });
    expect(unsaid(pcm, [said(0, 4000, "먼저"), said(18_000, 24_000, "끝")])).toEqual({
      from: 4000,
      to: 18_000,
    });
    expect(unsaid(pcm, [said(5000, 9000, "가"), said(15_000, 24_000, "나")])).toEqual({ from: 0, to: 5000 });
    expect(unsaid(pcm, [])).toEqual({ from: 0, to: 24_000 });
    // In any order.
    expect(unsaid(pcm, [said(18_000, 24_000, "끝"), said(0, 4000, "먼저")])).toEqual({
      from: 4000,
      to: 18_000,
    });
  });
  it("under 3 s, or quiet, is none; a sound that is no whole ms ends where what was sent ends", () => {
    expect(unsaid(pcm, [said(0, 4000, "먼저"), said(6999, 24_000, "끝")])).toBeUndefined();
    expect(unsaid(pcm, [said(0, 4000, "먼저"), said(7000, 24_000, "끝")])).toEqual({ from: 4000, to: 7000 });
    const quiet = s16(mix(noise(24_000, -75, 4), talk(8000, -20)));
    expect(unsaid(quiet, [said(0, 8000, "먼저")])).toBeUndefined();
    for (const more of [1, 7, 8, 9, 15]) {
      const odd = Buffer.concat([pcm, pcm.subarray(0, more * 2)]);
      expect(unsaid(odd, [])!.to).toBe(bytesMs(odd.length));
    }
  });
  it("a segment of 20 s or more stands for 0.4 s a letter and 1 s", () => {
    expect(unsaid(pcm, [said(0, 20_000, "네 네."), said(20_000, 24_000, "끝")])).toEqual({
      from: 1800,
      to: 20_000,
    });
    expect(unsaid(pcm, [said(0, 19_999, "네 네."), said(20_000, 24_000, "끝")])).toBeUndefined();
    // A decomposed syllable is one letter.
    expect(unsaid(pcm, [said(0, 20_000, "네 네.".normalize("NFD"))])!.from).toBe(1800);
  });
});

describe("#653 what may be taken", () => {
  it("mostlyVoice: the union of the voices over the stretch, from 60%; past its end by more than 20 ms: no", () => {
    expect(mostlyVoice([said(0, 6, "")], 10_000)).toBe(true);
    expect(mostlyVoice([said(0, 5.99, "")], 10_000)).toBe(false);
    // Two at once count once; the pause between two is not filled.
    expect(mostlyVoice([said(0, 5, ""), said(1, 5, "")], 10_000)).toBe(false);
    expect(mostlyVoice([said(0, 3, ""), said(3.4, 6.2, "")], 10_000)).toBe(false);
    expect(mostlyVoice([said(4, 10.02, "")], 10_000)).toBe(true);
    // In whole samples: not one more.
    expect(mostlyVoice([said(0, 10.02 + 1 / RATE, "")], 10_000)).toBe(false);
    expect(mostlyVoice([], 10_000)).toBe(false);
  });
  it("plausible: two letters a second, no repeats, more than known phrases", () => {
    const w = (text: string) => [said(0, 1000, text)];
    expect(plausible(w("가나다라마바"), 3000)).toBe(true);
    expect(plausible(w("가나다라마"), 3000)).toBe(false);
    expect(plausible(w("가나다라마".normalize("NFD")), 3000)).toBe(false);
    expect(plausible(w("Q. ".repeat(60)), 10_000)).toBe(false);
    expect(plausible(w("감사합니다. 시청해 주셔서 감사합니다."), 3000)).toBe(false);
    expect(plausible([], 3000)).toBe(false);
  });
});

describe("#653 a unit whose words leave some speech out", () => {
  it("C1, C3: the stretch alone is asked about and transcribed; its words go in at their time, the others as they are", async () => {
    const r = await run();
    expect(r.segments.map((s) => [s.text, s.startMs, s.endMs])).toEqual([
      [FIRST.text, 0, 4000],
      [BACK[0]!.text, 4200, 10_000],
      [BACK[1]!.text, 10_500, 17_800],
      [LAST.text, 18_000, 23_500],
    ]);
    const part = s16(TALK()).subarray(4 * RATE * 2, 18 * RATE * 2);
    expect(r.asked.at(-1)!.name).toBe("stretch");
    expect(r.asked.at(-1)!.pcm.equals(part)).toBe(true);
    expect(r.stretches()).toHaveLength(1);
    expect(r.stretches()[0]!.pcm.equals(part)).toBe(true);
    expect(r.stretches()[0]!.job.again).toEqual([[0, 14]]);
    expect(r.stretches()[0]!.job.language).toBe("ko");
    expect(scratch(r.t)).toEqual([]);
  });

  it("C3: the requests before it, and all of a unit with nothing left out, are today's", async () => {
    const req = (r: Awaited<ReturnType<typeof run>>) =>
      r.jobs.map(({ name, job }) => ({
        name,
        language: job.language,
        threshold: job.threshold,
        again: job.again,
        keys: Object.keys(job).sort(),
      }));
    /** The same requests and questions, in the same order, asked the same way, with the same sound (every byte). */
    const same = (x: Awaited<ReturnType<typeof run>>, y: Awaited<ReturnType<typeof run>>) => {
      expect(req(x)).toEqual(req(y));
      expect(x.heard.map(({ name, how }) => ({ name, how }))).toEqual(
        y.heard.map(({ name, how }) => ({ name, how })),
      );
      for (const k of ["jobs", "heard"] as const)
        expect(x[k].map((q, i) => q.pcm.equals(y[k][i]!.pcm))).toEqual(y[k].map(() => true));
    };
    const off = await run({ off: true });
    const on = await run();
    expect(off.texts).toEqual(TODAY);
    // With a stretch left out: its own question and request between, all the others today's.
    expect(off.heard.map((q) => q.name)).toEqual(["window.wav", "full.wav"]);
    expect(on.heard.map((q) => q.name)).toEqual(["stretch", "window.wav", "full.wav"]);
    same({ ...on, jobs: on.jobs.slice(0, 1), heard: on.heard.filter((q) => q.name !== "stretch") }, off);
    const whole = [seg(0, 12, "앞의 말"), seg(12, 23.5, "뒤의 말")];
    const [a, b] = [await run({ own: whole, off: true }), await run({ own: whole })];
    same(b, a);
    expect(b.segments).toEqual(a.segments);
  });

  it("C1: only the first of two stretches", async () => {
    const own = [FIRST, seg(9, 12, "가운데 말"), seg(20, 23.5, "끝말")];
    const r = await run({
      own,
      back: () => ({ ok: true, segments: [], again: [[seg(0, 5, "빠졌던 문장을 다시 적습니다.")]] }),
    });
    expect(r.stretches()).toHaveLength(1);
    expect(r.texts).toEqual([FIRST.text, "빠졌던 문장을 다시 적습니다.", "가운데 말", "끝말"]);
  });

  it("C3: a sound that is no whole ms, an answer past its end: whole times, and the transcript is read again", async () => {
    // Speech to the very end of a unit of 24 s and 7 samples.
    const pcm = Buffer.concat([s16(TALK()), s16(TALK()).subarray(0, 14)]);
    const r = await run({
      pcm,
      own: [FIRST],
      back: () => ({
        ok: true,
        segments: [],
        again: [
          [
            seg(0.1234, 10, "빠졌던 말을 여기에 하나도 빼지 않고 다시 적습니다 정말로."),
            seg(10.0004, 31.7, BACK[1]!.text),
          ],
        ],
      }),
    });
    expect(r.segments).toHaveLength(3);
    for (const s of r.segments) expect([s.startMs, s.endMs].every(Number.isInteger)).toBe(true);
    const sent = r.jobs[0]!.pcm;
    expect(r.segments.at(-1)!.endMs).toBe(bytesMs(sent.length));
    // The stored transcript is read through the API's own schema by `t.segments` above; once more, whole.
    expect(JSON.stringify(await r.t.transcript(r.id))).toContain(BACK[1]!.text);
  });

  it("C2: too little voice, too few letters, repeats, known phrases, no answer: today's words", async () => {
    const back = (again: Segment[]) => ({
      back: () => ({ ok: true as const, segments: [], again: [again] }),
    });
    const cases: [string, Part, number][] = [
      ["voice", { voices: () => ({ ok: true, turns: turns([0, 8.3]) }) }, 0],
      ["nobody", { voices: () => ({ ok: true, turns: [] }) }, 0],
      ["few", back([seg(0, 5, "이 시각 세계였습니다.")]), 1],
      ["repeats", back([seg(0, 13, "Q. ".repeat(80))]), 1],
      ["phrases", back([seg(0, 13, "시청해 주셔서 감사합니다. ".repeat(3))]), 1],
      ["empty", back([]), 1],
    ];
    for (const [name, o, n] of cases) {
      const r = await run(o);
      expect(r.texts, name).toEqual(TODAY);
      expect(r.stretches(), name).toHaveLength(n);
    }
  });
});

describe("#653 the known secrets", () => {
  const VALUE = "abQ7zzSYNTHunsaid653xyz";
  knownSecrets.add(VALUE);

  it("C4: a value in the words that came back is masked; words that would make one with those around them stay out", async () => {
    const back = (a: string, b: string) => ({
      back: () => ({
        ok: true as const,
        segments: [],
        again: [
          [
            { ...BACK[0]!, text: a },
            { ...BACK[1]!, text: b },
          ],
        ],
      }),
    });
    const whole = await run(back(`값은 ${VALUE} 입니다 여기까지 입니다`, BACK[1]!.text));
    expect(whole.texts[1]).toBe("값은 [숨김] 입니다 여기까지 입니다");
    const next = await run({
      ...back(BACK[0]!.text, `다음 문장도 여기에 다시 적습니다 ${VALUE.slice(0, 9)}`),
      own: [FIRST, { ...LAST, text: `${VALUE.slice(9)} 끝` }],
    });
    expect(next.stretches()).toHaveLength(1);
    expect(next.texts).toEqual([FIRST.text, `${VALUE.slice(9)} 끝`]);
  });

  it("C4: a value across the stretch, or one begun before it: nothing added, masked as today", async () => {
    for (const n of [1, 9, 20]) {
      const own = [
        { ...FIRST, text: `말해요 ${VALUE.slice(0, n)}` },
        { ...LAST, text: `${VALUE.slice(n)} 끝` },
      ];
      const r = await run({ own });
      expect(r.stretches()).toHaveLength(1);
      expect(r.texts).toEqual((await run({ own, off: true })).texts);
      expect(r.texts.join("")).toBe("말해요 [숨김] 끝");
    }
    const own = [{ ...FIRST, text: `말해요 ${VALUE[0]}` }];
    expect((await run({ own })).texts).toEqual((await run({ own, off: true })).texts);
  });

  /** Talk to 6 s, a short word at 8.5–9.1 s, talk 11.6–24 s. */
  const PCM = () =>
    mix(
      noise(24_000, -75, 4),
      cat(talk(6000, -20), silence(2500), talk(600, -20), silence(2500), talk(12_400, -20)),
    );
  /** What was said at 9.1–18 s (after the word). */
  const AFTER = [seg(2.6, 8.7, "빠졌던 문장을 여기에 모두 다시 적어 둡니다.")];
  const withWord = (word: string, last: string): Part & { pcm: Float64Array } => ({
    pcm: PCM(),
    own: [seg(0, 6, "먼저 말합니다."), { ...LAST, text: last }],
    short: [[seg(8.4, 9.1, word)]],
    back: () => ({ ok: true, segments: [], again: [AFTER] }),
  });

  it("C4: a value begun in a short word (#465) and ended in the words after the stretch stays masked", async () => {
    const free = await run(withWord("네.", "끝으로 말합니다."));
    expect(free.jobs[0]!.job.again).toHaveLength(1);
    expect(free.texts).toEqual(["먼저 말합니다.", "네.", AFTER[0]!.text, "끝으로 말합니다."]);
    const parts = withWord(VALUE.slice(0, 9), `${VALUE.slice(9)} 끝`);
    const r = await run(parts);
    expect(r.stretches()).toHaveLength(1);
    expect(r.texts).toEqual((await run({ ...parts, off: true })).texts);
    expect(r.texts.join("|")).toBe("먼저 말합니다.|[숨김]| 끝");
  });

  it("C4: a value registered while the stretch is transcribed is judged as it is then", async () => {
    const late = "zzLATEvalue653abcdefg";
    const o: Part = {
      own: [
        { ...FIRST, text: `말해요 ${late.slice(0, 9)}` },
        { ...LAST, text: `${late.slice(9)} 끝` },
      ],
      back: () => {
        knownSecrets.add(late);
        return { ok: true, segments: [], again: [BACK] };
      },
    };
    const r = await run(o);
    expect(r.texts.join("|")).toBe("말해요 [숨김]| 끝");
  });

  it("C4: a value registered meanwhile across a short word's place: neither the word nor the stretch's words go in", async () => {
    const late = "zzLATERvalue653abcdefg";
    const o = withWord("네.", `${late.slice(9)} 끝`);
    o.own![0] = seg(0, 6, `말해요 ${late.slice(0, 9)}`);
    const r = await run({
      ...o,
      back: () => {
        knownSecrets.add(late);
        return { ok: true, segments: [], again: [AFTER] };
      },
    });
    expect(r.stretches()).toHaveLength(1);
    expect(r.texts.join("|")).toBe("말해요 [숨김]| 끝");
  });

  /** Two units: the first ends in `first` and, 14 s later, the words that came back, ended in `end`; then `next`. */
  const two = (first: string, end: string, next: Part["next"]): Parameters<typeof run>[0] => ({
    pcm: mix(noise(24_000, -75, 4), cat(talk(22_000, -20), silence(2000))),
    pcm2: mix(
      noise(10_000, -75, 5),
      cat(silence(2500), talk(600, -20), silence(2500), talk(3000, -20), silence(1400)),
    ),
    own: [{ ...FIRST, text: first }],
    back: () => ({
      ok: true,
      segments: [],
      again: [
        [BACK[0]!, { ...BACK[1]!, text: `다음 문장도 여기에 하나도 빼지 않고 길게 다시 적어 둡니다 ${end}` }],
      ],
    }),
    ...(next ? { next } : {}),
  });

  it("C3, C4: words that could begin a value with the next unit's stay out: both units are as without them", async () => {
    // One letter, and four of another beginning, twice: the next unit's short word is the first five, its answer the rest.
    const [x, y] = ["q", "Wxyz"];
    knownSecrets.add(x + y + y);
    const o = (end: string) => two(FIRST.text, end, { own: [seg(5.7, 9.6, y)], short: [[seg(3, 4, x + y)]] });
    const off = await run({ ...o(x), off: true });
    expect(off.jobs.at(-1)!.job.again).toHaveLength(1);
    expect(off.texts.join("|")).toBe(`${FIRST.text}|[숨김]`);
    const on = await run(o(x));
    expect(on.stretches()).toHaveLength(1);
    expect(on.segments).toEqual(off.segments);
    // Ended otherwise, they go in, and the next unit is the same.
    const free = await run(o("끝."));
    expect(free.texts).toHaveLength(off.texts.length + 2);
    expect(free.segments.at(-1)).toEqual(off.segments.at(-1));
  });

  it("C3, C4: words that may bear on how the next unit is masked stay out: both units are as without them", async () => {
    const value = "SYNTHbeside653";
    knownSecrets.add(value);
    for (const form of ["hex", "base64"] as const) {
      const own = [seg(5.7, 9.6, `${Buffer.from(value).toString(form)} 끝`)];
      // The words' last character; the last ones before them. Then neither: they go in. (No value begins with "=".)
      for (const [first, end, adds] of [
        [FIRST.text, "=", 0],
        ["먼저 말합니다 XY=", "끝.", 0],
        [FIRST.text, "끝.", 2],
      ] as const) {
        const o = two(first, end, { own, short: [[seg(3, 4, "네.")]] });
        const off = await run({ ...o, off: true });
        const on = await run(o);
        expect(on.stretches()).toHaveLength(1);
        expect(on.texts).toHaveLength(off.texts.length + adds);
        expect(on.segments.filter((s) => !s.text.includes("문장"))).toEqual(off.segments);
        expect(off.texts.join("|")).toContain("[숨김]");
        if (first === FIRST.text) expect(off.texts).toEqual([first, "네.", "[숨김] 끝"]);
        else expect(off.texts[0]).toBe("먼저 말합니다 [숨김]");
      }
    }
  });

  const SPOKEN = "SYNTHbeside653";
  const hexOf = (v: string) => Buffer.from(v).toString("hex");
  for (const [n, first, rest, then] of [
    [1, hexOf(SPOKEN).slice(0, 2), [`${hexOf(SPOKEN).slice(2, 10)}\\\\`], `n${hexOf(SPOKEN).slice(10)}`],
    [2, "앞%4", [`6%31${hexOf(VALUE).slice(2, 20)}`, `${hexOf(VALUE).slice(20)} 끝`], "다음 말입니다."],
  ] as const)
    it(`C3, C4: words that may bear on how either unit is masked stay out: both are stored as today (${n})`, async () => {
      knownSecrets.add(SPOKEN);
      const o = {
        ...two(first, "끝.", { own: [seg(5.7, 9.6, then)], short: [[]] }),
        own: [{ ...FIRST, text: first }, ...rest.map((text, k) => seg(18 + 2 * k, 20 + 2 * k, text))],
      };
      const off = await run({ ...o, off: true });
      const on = await run(o);
      expect(on.stretches()).toHaveLength(1);
      // As the rows hold them: an answer of the API is masked once more on its way out.
      const [was, now] = [off, on].map((r) =>
        r.t.app.meetings!.pieces(r.id).flatMap((p) => p.segments ?? []),
      );
      expect(was!.map((x) => x.text).join("")).not.toBe("");
      // Those there today first, one by one; then that there are no others.
      expect(now!.filter((x) => was!.some((y) => y.start === x.start))).toEqual(was);
      expect(now).toEqual(was);
    });

  it("mayAdd: no value reaches or may cross either end of the words", () => {
    const reg = new KnownSecrets();
    reg.add("abcdefgh12345678");
    const may = (t: string[], i: number, ...w: string[]) => mayAdd(undefined, t, i, w, reg);
    expect(may(["앞 abcdefgh12345678.", "뒤 말"], 1, "새 말")).toBe(true);
    expect(may(["앞", "뒤"], 1, "새 abcdefgh12345678 말")).toBe(true);
    expect(may(["앞", "뒤 말"], 1, "새 말 a")).toBe(true); // what comes next is known, and makes none
    // Across the place; begun before it; ended right before it.
    expect(may(["앞 abcdefgh", "12345678 뒤"], 1, "새 말")).toBe(false);
    expect(may(["앞 a"], 1, "새 말")).toBe(false);
    expect(may(["앞 abcdefgh12345678"], 1, "새 말")).toBe(false);
    reg.add("abcdefgh1234567가");
    expect(may(["앞 abcdefgh1234567가"], 1, "새 말")).toBe(false);
    // Made with the words before, or after; the words' end may begin one, or ends one.
    expect(may(["앞 a", "뒤"], 1, "bcdefgh12345678 말")).toBe(false);
    expect(may(["앞", "12345678 뒤"], 1, "말 abcdefgh")).toBe(false);
    expect(may(["앞"], 1, "새 말 a")).toBe(false);
    expect(may(["앞"], 1, "새 말 abcdefgh12345678")).toBe(false);
    // The held words count as the ones before.
    const held: Held = { parts: [{ rowId: "p", index: 0, raw: "앞 a" }], masks: [] };
    expect(mayAdd(held, [], 0, ["새 말"], reg)).toBe(false);
    // No value registered: these two plain ones are free to be added to.
    for (const t of ["앞 a", "앞 Z"])
      expect(mayAdd(undefined, [t], 1, ["새 말 Z"], new KnownSecrets())).toBe(true);
  });

  it("mayAdd: not where what comes next may bear on either end of the words", () => {
    const reg = new KnownSecrets();
    reg.add("abcdefgh12345678");
    const hex = Buffer.from("abcdefgh12345678").toString("hex");
    const may = (t: string[], ...w: string[]) => mayAdd(undefined, t, 1, w, reg);
    for (const c of ["Z", "9", "+", "/", "_", "=", "-"]) {
      expect(may(["앞."], `새 말 ${c}`)).toBe(false);
      expect(may([`앞 ${c}`], "새 말.")).toBe(false);
      // Three characters of the unit's own after them are enough, and no fewer.
      expect(may(["앞.", "xYZ"], `새 말 ${c}`)).toBe(true);
      expect(may([`앞 ${c}`, "xYZ"], "새 말.")).toBe(true);
      expect(may(["앞.", "xY"], `새 말 ${c}`)).toBe(false);
      expect(may([`앞 ${c}`, "xY"], "새 말.")).toBe(false);
    }
    expect(may(["앞."], "새 말.")).toBe(true);
    // Up to where a value the unit ends inside begins.
    expect(may(["앞 Z", `xY${hex.slice(0, 9)}`], "새 말.")).toBe(false);
    expect(may(["앞 Z", `xYZ${hex.slice(0, 9)}`], "새 말.")).toBe(true);
  });

  it("mayAdd: one judgement of the held words, the unit's own and those that came back: coded text in any of them is no", () => {
    const reg = new KnownSecrets();
    reg.add("abcdefgh12345678");
    const may = (held: string, t: string[], ...w: string[]) =>
      mayAdd({ parts: [{ rowId: "p", index: 0, raw: held }], masks: [] }, t, 1, w, reg);
    for (const x of [
      "\\n",
      "\\\\",
      "\\u0041",
      "\\u{41}",
      "\\U00000041",
      "\\x41",
      "\\101",
      "\\",
      "%41",
      "%4",
      "%eD",
    ]) {
      expect(may(`말 ${x} 말.`, ["앞.", "뒤의 말."], "새 말.")).toBe(false);
      expect(may("말.", [`말 ${x} 말.`, "뒤의 말."], "새 말.")).toBe(false);
      expect(may("말.", ["앞.", `뒤의 ${x} 말.`], "새 말.")).toBe(false);
      expect(may("말.", ["앞.", "뒤의 말."], `새 ${x} 말.`)).toBe(false);
    }
    // Made where two of them meet: with the words, or without them.
    expect(may("말.", ["앞 30%", "41명입니다."], "새 말.")).toBe(false);
    expect(may("말.", ["앞 30%", "뒤의 말."], "41명입니다.")).toBe(false);
    expect(may("말.", ["앞.", "41명입니다."], "새 말 30%")).toBe(false);
    // What people say is none.
    for (const x of ["30%입니다.", "30% 올라", "2%p 올라", "30%.", "30%,", "R&D", "C++", "A/B"])
      expect(may(`말 ${x} 말.`, [`앞 ${x} 말.`, `뒤의 ${x} 말.`], `새 ${x} 말.`)).toBe(true);
    expect(may("말.", ["앞 30%", "뒤의 말 30%"], "새 말 30%")).toBe(true);
  });

  for (const form of ["as they are", "in base64 and hex"])
    it(`C3, C4: any values (${form}) and words: with the added words, every other word of the two units is stored as without them`, () => {
      let s = 653;
      const rnd = (n: number) => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % n;
      };
      const pick = (a: readonly string[]) => a[rnd(a.length)]!;
      const count = { added: 0, differ: 0, looseDiffer: 0 };
      for (let k = 0; k < 6000; k++) {
        const reg = new KnownSecrets();
        const al = [...pick(["ab", "abc", "aB1", "가나a", "a.b"])];
        const values = Array.from({ length: 1 + rnd(3) }, () =>
          Array.from({ length: 8 + rnd(4) }, () => pick(al)).join(""),
        );
        values.forEach((v) => reg.add(v));
        const coded = (v: string, again: boolean) => {
          const form = pick([v, Buffer.from(v).toString("base64"), Buffer.from(v).toString("hex")]);
          const as = pick(["%", "\\x", "\\u00"]);
          return again && rnd(2)
            ? form.replace(/[A-Za-z0-9]/g, (c) => (rnd(3) ? c : as + c.charCodeAt(0).toString(16)))
            : form;
        };
        /** Beginnings, ends and middles of the values, side by side or not. */
        const text = (again: boolean) => {
          let t = "";
          for (let i = 1 + rnd(3); i > 0; i--) {
            const v = form === "as they are" ? pick(values) : coded(pick(values), again);
            const a = rnd(v.length);
            t +=
              pick(["", "", "", " ", "말 ", "."]) + pick([v.slice(a), v.slice(0, a + 1), v.slice(a, a + 3)]);
          }
          return t + pick(["", "", "", "", ".", " 끝"]);
        };
        const texts = (n: number, again = !rnd(20)) => Array.from({ length: n }, () => text(again));
        const units = [1, 2].map((n) => {
          const again = n === 2 || !rnd(20);
          const own = texts(rnd(3), again);
          return { own, short: texts(rnd(2), again), at: rnd(own.length + 1) };
        });
        const [before, words, where] = [texts(rnd(3)), texts(1 + rnd(2)), rnd(4)];
        const stored = (rule?: typeof mayAdd | typeof mayInsert) => {
          const got: Record<string, string> = {};
          let held: Held | undefined;
          let added = false;
          const parts = (rowId: string, t: string[]) => t.map((raw, index) => ({ rowId, index, raw }));
          const store = (p: ReturnType<typeof parts>, final = false) => {
            const r = maskStream(held, p, final, reg);
            for (const w of r.writes) got[w.rowId + w.index] = (got[w.rowId + w.index] ?? "") + w.text;
            held = r.held;
          };
          store(parts("before", before));
          for (const [n, u] of units.entries()) {
            let all = parts(`own${n}.`, u.own);
            if (u.short.length && mayInsert(held, u.own, [u.at], reg))
              all = [...all.slice(0, u.at), ...parts(`short${n}.`, u.short), ...all.slice(u.at)];
            const i = where % (all.length + 1);
            const t = all.map((x) => x.raw);
            const ok =
              n === 0 &&
              (rule === mayAdd ? mayAdd(held, t, i, words, reg) : rule && mayInsert(held, t, [i], reg));
            if (ok) all = [...all.slice(0, i), ...parts("words", words), ...all.slice(i)];
            added ||= !!ok;
            store(all);
          }
          store([], true);
          const others = Object.entries(got).filter(([key]) => !key.startsWith("words"));
          return { added, others: JSON.stringify(others.sort()) };
        };
        const today = stored().others;
        const r = stored(mayAdd);
        count.added += Number(r.added);
        count.differ += Number(r.others !== today);
        count.looseDiffer += Number(stored(mayInsert).others !== today);
      }
      expect(count.differ).toBe(0);
      // They do go in, and the values here do collide: the check for #465's words alone lets some through.
      expect(count.added).toBeGreaterThan(1000);
      expect(count.looseDiffer).toBeGreaterThan(100);
    });
});

describe("#653 what goes wrong, and what stops it", () => {
  const fails: [string, Part][] = [
    ["the question fails", { voices: () => ({ ok: false, code: "audio_failed" }) }],
    [
      "the question throws",
      {
        voices: () => {
          throw new Error("boom");
        },
      },
    ],
    ["its words fail", { back: () => ({ ok: false, code: "audio_failed" }) }],
    [
      "its words throw",
      {
        back: () => {
          throw new Error("boom");
        },
      },
    ],
    ["no answer of its own", { back: () => ({ ok: true, segments: BACK }) }],
    ["two answers", { back: () => ({ ok: true, segments: [], again: [BACK, BACK] }) }],
  ];
  for (const [name, o] of fails)
    it(`C5: ${name}: today's words, the piece done, nothing left`, async () => {
      const r = await run(o);
      expect(r.texts).toEqual(TODAY);
      expect(r.t.app.meetings!.pieces(r.id).map((p) => [p.status, p.errorCode])).toEqual([["done", null]]);
      expect(scratch(r.t)).toEqual([]);
    });

  /** Held at the question (`voices`) or the words (`back`) until let go or its signal is aborted (never, when `deaf`). */
  async function during(
    what: "voices" | "back",
    o: { deaf?: boolean; limits?: Record<string, number> } = {},
  ) {
    let seen!: () => void;
    const reached = new Promise<void>((r) => (seen = r));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const signals: (AbortSignal | undefined)[] = [];
    const hold = async (signal: AbortSignal | undefined) => {
      signals.push(signal);
      seen();
      const aborted = new Promise<void>((r) => signal?.addEventListener("abort", () => r(), { once: true }));
      await Promise.race([held, ...(o.deaf ? [] : [aborted])]);
    };
    const r = rig({
      voices: async (signal, s) => {
        if (what === "voices") await hold(signal);
        return { ok: true, turns: turns([0, s]) };
      },
      back: async (_job, signal) => {
        if (what === "back") await hold(signal);
        return { ok: true, segments: [], again: [BACK] };
      },
    });
    const t = await start({
      speech: "production",
      unsaid: "production",
      runner: r.fake,
      ...(o.limits ? { limits: o.limits } : {}),
    });
    const m = await t.create();
    const id = m.conversation.id;
    await t.finish(m, 1);
    await t.upload(m, 1, Buffer.concat([WEBM_HEAD, s16(TALK())]));
    await reached;
    return { t, r, id, release, signals };
  }

  for (const what of ["voices", "back"] as const) {
    it(`C5: held at ${what} and let go: the words go in — what the cases below stop`, async () => {
      const { t, id, release } = await during(what);
      release();
      await t.idle();
      expect((await t.segments(id)).map((s) => s.text)).toEqual(WITH);
    });

    for (const deaf of [false, true])
      it(`C5: its own time runs out at ${what}${deaf ? " (a runner that never ends)" : ""}: today's words are stored, the meeting goes on`, async () => {
        const { t, r, id, signals, release } = await during(what, {
          deaf,
          limits: { unsaidEndMs: 3000, unsaidLeastMs: 1 },
        });
        await t.idle();
        expect((await t.segments(id)).map((s) => s.text)).toEqual(TODAY);
        expect(t.app.meetings!.pieces(id).map((p) => [p.status, p.errorCode])).toEqual([["done", null]]);
        expect((await t.view(id)).errorCode).toBeNull();
        expect(signals[0]!.aborted).toBe(true);
        expect(r.stretches()).toHaveLength(what === "back" ? 1 : 0);
        release();
        await t.idle();
        expect((await t.segments(id)).map((s) => s.text)).toEqual(TODAY);
        expect(scratch(t)).toEqual([]);
      });

    for (const how of ["stop", "delete", "switch", "permission"] as const)
      it(`C5: ${how} at ${what}: nothing stored, no step folder`, async () => {
        const { t, r, id, release } = await during(what);
        if (how === "stop") await t.api(t.f.cookies.owner, "POST", `/api/meetings/${id}/stop`, {});
        else if (how === "delete") await t.api(t.f.cookies.owner, "DELETE", `/api/conversations/${id}`);
        else if (how === "switch") t.app.meetings!.setEnabled(false);
        else {
          const url = `/api/admin/users/${t.f.users.owner.id}/skills`;
          const set = async (skills: string[]) =>
            expect((await t.api(t.f.cookies.admin, "PUT", url, { skills })).statusCode).toBe(200);
          await set(["python-scratchpad"]);
          release();
          await t.idle();
          await set(["python-scratchpad", AUDIO_SKILL]);
        }
        release();
        await t.idle();
        expect(r.stretches()).toHaveLength(what === "back" ? 1 : 0);
        expect(t.app.meetings!.pieces(id).flatMap((p) => p.segments ?? [])).toEqual([]);
        expect(scratch(t)).toEqual([]);
      });
  }

  it("C5: an answer that comes after its time, before the timer has run: today's words", async () => {
    const limits = { unsaidEndMs: 3000, unsaidLeastMs: 1 };
    // Nothing else runs meanwhile: the timer is due, but the answer is there first.
    const late = (ms: number) => () => {
      const until = performance.now() + ms;
      while (performance.now() < until);
      return { ok: true as const, segments: [], again: [BACK] };
    };
    expect((await run({ limits, back: late(1) })).texts).toEqual(WITH);
    const r = await run({ limits, back: late(3000) });
    expect(r.stretches()).toHaveLength(1);
    expect(r.texts).toEqual(TODAY);
    expect(r.t.app.meetings!.pieces(r.id).map((p) => [p.status, p.errorCode])).toEqual([["done", null]]);
  });

  it("C6: with less than its least time left, it does not begin", async () => {
    const r = await run({ limits: { unsaidEndMs: 1000, unsaidLeastMs: 1001 } });
    expect(r.asked.filter((x) => x.name === "stretch")).toEqual([]);
    expect(r.stretches()).toEqual([]);
    expect(r.texts).toEqual(TODAY);
  });

  it("under 자동 감지 the language of the unit's words is the stretch's; none known: its own", async () => {
    for (const [language, want] of [
      ["en", "en"],
      [undefined, null],
    ] as const) {
      const r = rig(language ? { language } : {});
      const t = await start({ speech: "production", unsaid: "production", runner: r.fake });
      const c = await t.api(t.f.cookies.owner, "POST", "/api/meetings", { sourceLang: "auto" });
      const m = c.json() as Awaited<ReturnType<App["create"]>>;
      await t.finish(m, 1);
      await t.upload(m, 1, Buffer.concat([WEBM_HEAD, s16(TALK())]));
      await t.idle();
      expect(r.stretches()[0]!.job.language).toBe(want);
    }
  });
});
