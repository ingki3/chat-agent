import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import {
  meetingLines,
  meetingLineText,
  meetingNameOf,
  type MeetingSegment,
  type MeetingTranscript,
  type SetName,
} from "@agentlee/shared";
import { Transcript } from "../src/meeting/Meeting.js";

vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));

/** #660: the names of a meeting's speaker numbers, written by its owner or found. Every name here is invented. */
const made = (said: [number | null, string][]): MeetingTranscript => ({
  version: 1,
  pieces: [
    {
      seq: 0,
      status: "done",
      errorCode: null,
      segments: said.map(([speaker, text], i): MeetingSegment => ({
        startMs: i * 5000,
        endMs: i * 5000 + 4000,
        speaker,
        text,
      })),
    },
  ],
});
const html = (said: [number | null, string][], set: SetName[] = [], onName?: () => Promise<void>) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      lines: meetingLines(made(said), set),
      head: "",
      folded: false,
      onFold: () => {},
      hideTranslation: false,
      onName,
    }),
  );

it("C10: a written name is on every line of its number; an empty one leaves the number; two may be the same", () => {
  const t = made([
    [0, "안녕하세요. 홍길동입니다."],
    [1, "반갑습니다."],
    [null, "음."],
    [2, "안녕하세요. 김서연입니다."],
    [0, "시작하죠."],
  ]);
  const set = [
    { speaker: 0, name: "박도윤" },
    { speaker: 1, name: "박도윤" },
    { speaker: 2, name: "" },
  ];
  expect(meetingLines(t, set).map(meetingLineText)).toEqual([
    "[00:00] 화자 1(박도윤): 안녕하세요. 홍길동입니다.",
    "[00:05] 화자 2(박도윤): 반갑습니다.",
    "[00:10] 음.",
    "[00:15] 화자 3: 안녕하세요. 김서연입니다.",
    "[00:20] 화자 1(박도윤): 시작하죠.",
  ]);
  // None written: the numbers, whatever the words say.
  expect(meetingLines(t).map(meetingLineText).join()).not.toContain("(");
});

it("C9: the panel shows a written name, which number it is and where that speaker first spoke; none: as before", () => {
  const said: [number | null, string][] = [
    [null, "음."],
    [0, "안녕하세요."],
    [1, "반갑습니다."],
    [0, "시작하죠."],
  ];
  const some = html(said, [{ speaker: 0, name: "홍길동" }]);
  expect(some).toContain(
    '<span class="meeting-speaker">홍길동</span> · 화자 1 <span class="meeting-time">[00:05]',
  );
  expect(some).toContain('<span class="meeting-speaker">화자 2</span>');
  expect(html(said)).not.toContain("meeting-names");
});

it("C1, C6: a found name is on every line with (추정), its time that of the line it is in; written over: no mark", () => {
  const said: [number | null, string][] = [
    [0, "소리 잘 들리시나요?"],
    [1, "관장님, 잘 들려요."],
    [0, "네, 시작하죠."],
  ];
  const found = html(said, [{ speaker: 0, name: "관장", foundMs: 5000 }], async () => {});
  expect(found).toContain(
    '<span class="meeting-speaker">관장(추정)</span> · 화자 1 <span class="meeting-time">[00:05]',
  );
  expect(found.match(/관장\(추정\)/g)).toHaveLength(3);
  expect(found).toContain("(추정)은 대화에서 찾은 이름이에요.");
  expect(html(said, [{ speaker: 0, name: "관장" }], async () => {})).not.toContain("추정");
});

it.each([
  ["  홍길동 ", "홍길동"],
  ["홍길동".normalize("NFD"), "홍길동"],
  ["Alex  O'Neil-Kim", "Alex O'Neil-Kim"],
  ["홍\u3000길동\n", "홍 길동"],
  ["O’Neil", "O'Neil"],
  ["", ""],
  ["가".repeat(30), "가".repeat(30)],
  ["가".repeat(31), null],
  ["홍길동): [00:10]", null],
  [`김${" ".repeat(300)}서연`, "김 서연"],
])("C11: a name as written: %j → %j", (raw, name) => {
  expect(meetingNameOf(raw)).toBe(name);
});

it("C9: names can be written only when the panel is given a way to, and there is a speaker", () => {
  expect(html([[0, "시작하죠."]])).not.toContain("이름 고치기");
  expect(html([[0, "시작하죠."]], [], async () => {})).toContain("이름 고치기");
  expect(html([[null, "시작하죠."]], [], async () => {})).not.toContain("이름 고치기");
});
