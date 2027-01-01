import { describe, expect, it } from "vitest";
import { meetingLines, meetingLineText, type MeetingLine } from "@agentlee/shared";
import { checkNames, namesShown, type OfferedName } from "../src/meetings/names.js";
import { maskMeeting } from "../src/meetings/redact.js";
import { KnownSecrets } from "../src/secrets/known.js";

/**
 * #660: the names a model offers for a meeting's speakers, checked against the transcript it read — and which stored
 * names are shown. No model is asked. Every name is invented; speakers are counted from 0 here (the tool from 1).
 */
type Said = [speaker: number | null, text: string, startMs?: number];
const made = (said: Said[]): MeetingLine[] =>
  meetingLines({
    pieces: [
      {
        seq: 1,
        status: "done",
        errorCode: null,
        segments: said.map(([speaker, text, startMs], i) => ({
          startMs: startMs ?? i * 5000,
          endMs: (startMs ?? i * 5000) + 4000,
          speaker,
          text,
        })),
      },
    ],
  });
const TALK: Said[] = [
  [0, "김팀장님, 안녕하세요?"],
  [1, "네, 잘 지내시죠"],
  [0, "저는 홍길동입니다"],
  [2, "박 도윤 씨와 같이 왔어요"],
  [null, "음"],
  [3, "[숨김] 저는 이하늘입니다"],
];
const offer = (speaker: number, name: string | null, ...at: string[]): OfferedName => ({ speaker, name, at });
const HONG = offer(0, "홍길동", "00:10");
/** What is kept of these, beside one that is right (speaker 0). */
const kept = (offers: OfferedName[], said = TALK, taken: number[] = []) =>
  checkNames(made(said), [HONG, ...offers], new Set(taken)).map((n) => `${n.speaker}:${n.name}@${n.line}`);

describe("checkNames (C2, C3)", () => {
  it("a name called and answered: kept with the line it is written in", () => {
    expect(kept([offer(1, "김팀장", "00:00", "00:05")])).toEqual(["0:홍길동@1.2", "1:김팀장@1.0"]);
    expect(kept([offer(1, null), offer(2, null, "00:05")])).toEqual(["0:홍길동@1.2"]);
  });

  it.each<[string, OfferedName]>([
    ["no such number", offer(7, "김팀장", "00:00", "00:05")],
    ["no evidence", offer(1, "김팀장")],
    ["one time that no line has", offer(1, "김팀장", "00:00", "00:05", "00:06")],
    ["a name no line says", offer(1, "이서연", "00:00", "00:05")],
    ["a name said elsewhere than its evidence", offer(1, "김팀장", "00:05")],
    ["other spaces than the line's", offer(2, "박도윤", "00:15")],
    ["a wide space", offer(2, "박\u3000도윤", "00:15")],
    ["a name to tidy", offer(1, " 김팀장", "00:00", "00:05")],
    ["only another's words", offer(1, "김팀장", "00:00")],
    ["a masked line", offer(3, "이하늘", "00:25")],
    ["one letter", offer(1, "김", "00:00", "00:05")],
    ["letters a name has not", offer(1, "김팀장님, 안녕", "00:00", "00:05")],
  ])("%s: this one stays a number, the other is kept", (_why, bad) => {
    expect(kept([bad])).toEqual(["0:홍길동@1.2"]);
  });

  it("2 and 30 letters are names, 31 are not", () => {
    const long = "가".repeat(31);
    const said: Said[] = [...TALK, [4, `저는 ${long}`]];
    expect(kept([offer(4, long.slice(1), "00:30")], said)).toEqual([
      "0:홍길동@1.2",
      `4:${long.slice(1)}@1.6`,
    ]);
    expect(kept([offer(4, long, "00:30")], said)).toEqual(["0:홍길동@1.2"]);
    expect(kept([offer(4, "가가", "00:30")], said)).toContain("4:가가@1.6");
  });

  it("a speaker whose only own evidence is masked stays a number, though the name is in another's line", () => {
    const said: Said[] = [
      [0, "저는 홍길동입니다", 10_000],
      [0, "이하늘 님"],
      [3, "네 [숨김]"],
    ];
    expect(kept([offer(3, "이하늘", "00:05", "00:10")], [[1, "음", 0], said[1]!, said[2]!])).toEqual([]);
    expect(kept([offer(3, "이하늘", "00:05", "00:10")], [[1, "음", 0], said[1]!, [3, "네"]])).toEqual([
      "3:이하늘@1.1",
    ]);
  });

  it("only a line as it was said is evidence", () => {
    const registry = new KnownSecrets();
    registry.add("SYNTH660 가나 다라마바");
    const said: Said[] = [
      [0, "저는 홍길동입니다"],
      [0, "번호는 SYNTH660 가"],
      [0, "나 다"],
      [1, "라마바 저는 이하늘입니다"],
      [2, "저는 박도윤입니다"],
    ];
    const masked = maskMeeting(
      said.map(([, text]) => text),
      undefined,
      registry,
    ).stored;
    expect(masked[3]).toBe(" 저는 이하늘입니다");
    const read = said.map(([speaker], i): Said => [speaker, masked[i]!, i * 5000]);
    const offers = [offer(0, "홍길동", "00:00"), offer(1, "이하늘", "00:15"), offer(2, "박도윤", "00:20")];
    const names = (lines: Said[]) =>
      checkNames(made(lines), offers, new Set()).map((n) => `${n.speaker}:${n.name}`);
    expect(names(read)).toEqual(["0:홍길동", "2:박도윤"]);
    expect(names(said)).toEqual(["0:홍길동", "1:이하늘", "2:박도윤"]);
    // Nor is it the speaker's own word for a name another line says.
    expect(checkNames(made(read), [offer(1, "박도윤", "00:15", "00:20")], new Set())).toEqual([]);
  });

  it("the line right after one that ends in a mask is no evidence, whole as it may be (a known limit): another line is", () => {
    const registry = new KnownSecrets();
    registry.add("SYNTH660 가나 다라마바");
    const texts = [
      "번호는 SYNTH660 가나 다라마바",
      "저는 이하늘입니다",
      "저는 박도윤입니다",
      "네, 이하늘이요",
    ];
    const stored = maskMeeting(texts, undefined, registry).stored;
    expect(stored[0]).not.toBe(texts[0]);
    expect(stored.slice(1)).toEqual(texts.slice(1));
    const lines = made([0, 1, 2, 1].map((speaker, i): Said => [speaker, stored[i]!, i * 5000]));
    const names = (...o: ReturnType<typeof offer>[]) =>
      checkNames(lines, o, new Set()).map((n) => `${n.speaker}:${n.name}`);
    expect(names(offer(1, "이하늘", "00:05"), offer(2, "박도윤", "00:10"))).toEqual(["2:박도윤"]);
    expect(names(offer(1, "이하늘", "00:05", "00:15"))).toEqual(["1:이하늘"]);
  });

  it("one name for two numbers, its spaces apart: both stay numbers — also when one of them would fail anyway", () => {
    const said: Said[] = [
      [0, "저는 홍길동입니다", 10_000],
      [1, "저는 김 서연입니다", 20_000],
      [2, "저는 김서연입니다", 30_000],
    ];
    expect(kept([offer(1, "김 서연", "00:20"), offer(2, "김서연", "00:30")], said)).toEqual(["0:홍길동@1.0"]);
    expect(kept([offer(1, "김 서연", "00:20"), offer(2, "김서연", "09:99")], said)).toEqual(["0:홍길동@1.0"]);
  });

  it("two names for one number: that number only; the same one twice is one", () => {
    expect(kept([offer(1, "김팀장", "00:00", "00:05"), offer(1, "잘 지내시죠", "00:05")])).toEqual([
      "0:홍길동@1.2",
    ]);
    expect(kept([offer(1, "김팀장", "00:05"), offer(1, "김팀장", "00:00", "00:05")])).toEqual([
      "0:홍길동@1.2",
      "1:김팀장@1.0",
    ]);
  });

  it("a number its owner wrote or cleared takes none", () => {
    expect(kept([offer(1, "김팀장", "00:00", "00:05")], TALK, [1])).toEqual(["0:홍길동@1.2"]);
  });

  it("several lines in one second: one of them is enough; from one hour on h:mm:ss", () => {
    const said: Said[] = [
      [0, "저는 홍길동입니다", 10_000],
      [2, "김팀장님", 3_599_100],
      [1, "네", 3_599_900],
      [2, "이대리님도요", 3_600_000],
      [3, "네네", 3_600_500],
    ];
    expect(kept([offer(1, "김팀장", "59:59"), offer(3, "이대리", "1:00:00")], said)).toEqual([
      "0:홍길동@1.0",
      "1:김팀장@1.1",
      "3:이대리@1.3",
    ]);
    expect(kept([offer(3, "이대리", "60:00")], said)).toEqual(["0:홍길동@1.0"]);
  });
});

describe("namesShown (C3, C5)", () => {
  const found = (speaker: number, name: string, line: string) => ({ speaker, name, line });
  const wrote = (speaker: number, name: string) => ({ speaker, name, line: null });
  const show = (...rows: Parameters<typeof namesShown>[0][number][]) => namesShown(rows, made(TALK));

  it("a found name has the time of its line; a written one none", () => {
    expect(show(found(1, "김팀장", "1.0"), wrote(2, "박도윤"), wrote(3, ""))).toEqual([
      { speaker: 1, name: "김팀장", foundMs: 0 },
      { speaker: 2, name: "박도윤" },
      { speaker: 3, name: "" },
    ]);
  });

  it("one a written name equals, its spaces apart, is not shown; written ones may be equal", () => {
    expect(show(found(1, "김팀장", "1.0"), wrote(2, "김 팀장"))).toEqual([{ speaker: 2, name: "김 팀장" }]);
    expect(show(wrote(1, "김팀장"), wrote(2, "김팀장"))).toHaveLength(2);
    // (Cleared: shown again.)
    expect(show(found(1, "김팀장", "1.0"), wrote(2, ""))).toContainEqual({
      speaker: 1,
      name: "김팀장",
      foundMs: 0,
    });
  });

  it("one its line no longer says, or that is masked itself, is not shown", () => {
    expect(show(found(1, "이서연", "1.0"), found(0, "홍길동", "9.9"))).toEqual([]);
    expect(show(found(3, "[숨김]", "1.5"))).toEqual([]);
  });

  it("a name is looked for in what its line says alone", () => {
    const says = (text: string) => namesShown([found(0, "숨김", "1.0")], made([[0, text]]));
    expect(says("저는 숨김이라고 해요")).toHaveLength(1);
    expect(says("[숨김] 저는 숨김이라고 해요")).toHaveLength(1);
    expect(says("저는 [숨김]이라고 해요")).toEqual([]);
    expect(namesShown([found(0, "홍길동", "1.0")], made([[0, "저는 홍[숨김]길동"]]))).toEqual([]);
  });
});

it("C1, C7: every line of the number has it, earlier ones too — (추정) as the model reads it", () => {
  const lines = made(TALK);
  const names = namesShown(
    [
      { speaker: 0, name: "홍길동", line: "1.2" },
      { speaker: 1, name: "김팀장", line: null },
    ],
    lines,
  );
  const named = meetingLines(
    {
      pieces: [
        {
          seq: 1,
          status: "done",
          errorCode: null,
          segments: TALK.map(([speaker, text], i) => ({ startMs: i * 5000, endMs: i * 5000, speaker, text })),
        },
      ],
    },
    names,
  ).map(meetingLineText);
  expect(named.slice(0, 5)).toEqual([
    "[00:00] 화자 1(홍길동, 추정): 김팀장님, 안녕하세요?",
    "[00:05] 화자 2(김팀장): 네, 잘 지내시죠",
    "[00:10] 화자 1(홍길동, 추정): 저는 홍길동입니다",
    "[00:15] 화자 3: 박 도윤 씨와 같이 왔어요",
    "[00:20] 음",
  ]);
});
