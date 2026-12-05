import { describe, expect, it } from "vitest";
import { labelSpeakers, mergeTranscript } from "../src/audio/merge.js";
import type { Segment, SpeakerTurn } from "../src/audio/runner.js";

/**
 * #273 stage ④ (review R8): `mergeTranscript` was split into `labelSpeakers` (who said each timed text) and the
 * joining. The snapshots below were written by the implementation before the split and never regenerated: the
 * split must give the very same transcripts. `labelSpeakers` is checked against the same golden outputs (its labels,
 * renamed in order of first appearance and joined, are those transcripts).
 */

const CASES: {
  name: string;
  stt: Segment[];
  turns: SpeakerTurn[] | undefined;
  o: { maxSpeakers?: number; maxChars: number };
}[] = [
  {
    name: "order reversed in the input; first appearance decides the names",
    stt: [
      { start: 10, end: 12, text: "셋째" },
      { start: 0, end: 2, text: "첫째" },
      { start: 5, end: 7, text: "둘째" },
    ],
    turns: [
      { speaker: 7, start: 0, end: 3 },
      { speaker: 2, start: 4, end: 8 },
      { speaker: 7, start: 9, end: 13 },
    ],
    o: { maxChars: 100 },
  },
  {
    name: "a tie in overlap goes to the lower speaker number",
    stt: [{ start: 0, end: 4, text: "동률" }],
    turns: [
      { speaker: 5, start: 0, end: 2 },
      { speaker: 3, start: 2, end: 4 },
    ],
    o: { maxChars: 100 },
  },
  {
    name: "no overlap: the nearest turn",
    stt: [
      { start: 20, end: 21, text: "가까운 쪽" },
      { start: 0.5, end: 0.9, text: "앞" },
    ],
    turns: [
      { speaker: 1, start: 1, end: 5 },
      { speaker: 4, start: 22, end: 30 },
    ],
    o: { maxChars: 100 },
  },
  {
    name: "no turns at all: every speaker null (undefined)",
    stt: [
      { start: 0, end: 1, text: "하나" },
      { start: 1.5, end: 2, text: "둘" },
    ],
    turns: undefined,
    o: { maxChars: 100 },
  },
  {
    name: "empty turns: every speaker null",
    stt: [
      { start: 0, end: 1, text: "하나" },
      { start: 5, end: 6, text: "둘" },
    ],
    turns: [],
    o: { maxChars: 100 },
  },
  {
    name: "maxSpeakers folds the quietest speaker into the nearest kept one",
    stt: [
      { start: 0, end: 5, text: "길게 말함" },
      { start: 6, end: 6.5, text: "짧게" },
      { start: 8, end: 14, text: "다른 사람" },
    ],
    turns: [
      { speaker: 0, start: 0, end: 5 },
      { speaker: 2, start: 6, end: 6.5 },
      { speaker: 1, start: 8, end: 14 },
    ],
    o: { maxSpeakers: 2, maxChars: 100 },
  },
  {
    name: "a pause of exactly 2 s is not joined; 1.99 s is",
    stt: [
      { start: 0, end: 1, text: "가" },
      { start: 2.99, end: 3.5, text: "나" },
      { start: 5.5, end: 6, text: "다" },
    ],
    turns: [{ speaker: 0, start: 0, end: 10 }],
    o: { maxChars: 100 },
  },
  {
    name: "the join limit counts code points (an emoji is one)",
    stt: [
      { start: 0, end: 1, text: "😀😀" },
      { start: 1, end: 2, text: "가나" },
      { start: 2, end: 3, text: "다" },
    ],
    turns: [{ speaker: 0, start: 0, end: 3 }],
    o: { maxChars: 5 },
  },
  {
    name: "blank texts are left out (and never name a speaker)",
    stt: [
      { start: 0, end: 1, text: "   " },
      { start: 2, end: 3, text: "말" },
      { start: 4, end: 5, text: "" },
    ],
    turns: [
      { speaker: 9, start: 0, end: 1 },
      { speaker: 3, start: 2, end: 3 },
    ],
    o: { maxChars: 100 },
  },
  {
    name: "equal starts: sorted by end; a speaker change splits",
    stt: [
      { start: 1, end: 3, text: "긴 것" },
      { start: 1, end: 2, text: "짧은 것" },
      { start: 3, end: 4, text: "끝" },
    ],
    turns: [
      { speaker: 0, start: 0, end: 2.5 },
      { speaker: 1, start: 2.5, end: 5 },
    ],
    o: { maxChars: 100 },
  },
];

describe("mergeTranscript split (golden, written before the split)", () => {
  it("order reversed in the input; first appearance decides the names", () => {
    const c = CASES[0]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 2,
            "speaker": "speaker_1",
            "start": 0,
            "text": "첫째",
          },
          {
            "end": 7,
            "speaker": "speaker_2",
            "start": 5,
            "text": "둘째",
          },
          {
            "end": 12,
            "speaker": "speaker_1",
            "start": 10,
            "text": "셋째",
          },
        ],
        "speakers": 2,
      }
    `);
  });
  it("a tie in overlap goes to the lower speaker number", () => {
    const c = CASES[1]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 4,
            "speaker": "speaker_1",
            "start": 0,
            "text": "동률",
          },
        ],
        "speakers": 1,
      }
    `);
  });
  it("no overlap: the nearest turn", () => {
    const c = CASES[2]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 0.9,
            "speaker": "speaker_1",
            "start": 0.5,
            "text": "앞",
          },
          {
            "end": 21,
            "speaker": "speaker_2",
            "start": 20,
            "text": "가까운 쪽",
          },
        ],
        "speakers": 2,
      }
    `);
  });
  it("no turns at all: every speaker null (undefined)", () => {
    const c = CASES[3]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 2,
            "speaker": null,
            "start": 0,
            "text": "하나 둘",
          },
        ],
        "speakers": 0,
      }
    `);
  });
  it("empty turns: every speaker null", () => {
    const c = CASES[4]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 1,
            "speaker": null,
            "start": 0,
            "text": "하나",
          },
          {
            "end": 6,
            "speaker": null,
            "start": 5,
            "text": "둘",
          },
        ],
        "speakers": 0,
      }
    `);
  });
  it("maxSpeakers folds the quietest speaker into the nearest kept one", () => {
    const c = CASES[5]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 6.5,
            "speaker": "speaker_1",
            "start": 0,
            "text": "길게 말함 짧게",
          },
          {
            "end": 14,
            "speaker": "speaker_2",
            "start": 8,
            "text": "다른 사람",
          },
        ],
        "speakers": 2,
      }
    `);
  });
  it("a pause of exactly 2 s is not joined; 1.99 s is", () => {
    const c = CASES[6]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 3.5,
            "speaker": "speaker_1",
            "start": 0,
            "text": "가 나",
          },
          {
            "end": 6,
            "speaker": "speaker_1",
            "start": 5.5,
            "text": "다",
          },
        ],
        "speakers": 1,
      }
    `);
  });
  it("the join limit counts code points (an emoji is one)", () => {
    const c = CASES[7]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 2,
            "speaker": "speaker_1",
            "start": 0,
            "text": "😀😀 가나",
          },
          {
            "end": 3,
            "speaker": "speaker_1",
            "start": 2,
            "text": "다",
          },
        ],
        "speakers": 1,
      }
    `);
  });
  it("blank texts are left out (and never name a speaker)", () => {
    const c = CASES[8]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 3,
            "speaker": "speaker_1",
            "start": 2,
            "text": "말",
          },
        ],
        "speakers": 1,
      }
    `);
  });
  it("equal starts: sorted by end; a speaker change splits", () => {
    const c = CASES[9]!;
    expect(mergeTranscript(c.stt, c.turns, c.o)).toMatchInlineSnapshot(`
      {
        "segments": [
          {
            "end": 3,
            "speaker": "speaker_1",
            "start": 1,
            "text": "짧은 것 긴 것",
          },
          {
            "end": 4,
            "speaker": "speaker_2",
            "start": 3,
            "text": "끝",
          },
        ],
        "speakers": 2,
      }
    `);
  });
});

describe("labelSpeakers", () => {
  it("labels in input order, 0-based in order of first appearance (sorted by time); blank texts null", () => {
    expect(labelSpeakers(CASES[0]!.stt, CASES[0]!.turns)).toEqual({ labels: [0, 0, 1], speakers: 2 });
    expect(labelSpeakers(CASES[1]!.stt, CASES[1]!.turns)).toEqual({ labels: [0], speakers: 1 });
    expect(labelSpeakers(CASES[2]!.stt, CASES[2]!.turns)).toEqual({ labels: [1, 0], speakers: 2 });
    expect(labelSpeakers(CASES[3]!.stt, CASES[3]!.turns)).toEqual({ labels: [null, null], speakers: 0 });
    expect(labelSpeakers(CASES[4]!.stt, CASES[4]!.turns)).toEqual({ labels: [null, null], speakers: 0 });
    expect(labelSpeakers(CASES[5]!.stt, CASES[5]!.turns, { maxSpeakers: 2 })).toEqual({
      labels: [0, 0, 1],
      speakers: 2,
    });
    expect(labelSpeakers(CASES[8]!.stt, CASES[8]!.turns)).toEqual({ labels: [null, 0, null], speakers: 1 });
    expect(labelSpeakers(CASES[9]!.stt, CASES[9]!.turns)).toEqual({ labels: [0, 0, 1], speakers: 2 });
  });

  it("its labels, named and joined, are the golden transcripts", () => {
    for (const c of CASES) {
      const { labels } = labelSpeakers(
        c.stt,
        c.turns,
        c.o.maxSpeakers ? { maxSpeakers: c.o.maxSpeakers } : {},
      );
      const merged = mergeTranscript(c.stt, c.turns, c.o);
      // Every non-blank text's label, in time order, is the speaker of the line it went into.
      const order = c.stt
        .map((s, i) => ({ s, i }))
        .sort((a, b) => a.s.start - b.s.start || a.s.end - b.s.end)
        .filter(({ s }) => s.text.trim());
      const named = order.map(({ i }) => (labels[i] === null ? null : `speaker_${labels[i]! + 1}`));
      const lines = merged.segments.map((l) => l.speaker);
      // Joined lines collapse runs of one speaker: the label runs give the line speakers.
      const runs = named.filter((n, k) => k === 0 || n !== named[k - 1]);
      expect(runs.filter((n, k) => k === 0 || n !== runs[k - 1])).toEqual(
        lines.filter((n, k) => k === 0 || n !== lines[k - 1]),
      );
    }
  });
});
