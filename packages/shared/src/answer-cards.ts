import type { AnswerComponent, ComponentTest, TemplateLine } from "./answer-components.js";
import { MEDIA_LIMITS } from "./media.js";

/**
 * 대화 안의 카드 (#725 — docs/decisions/answer-components.md, '카드'): what an answer shows whose state goes on changing
 * after it, most with buttons. The convention's fields, with two more lines of the test template: T7 a press (twice, its
 * answer lost, refused), T8 coming back (left and come back to, the live stream gone). Its column in the document's
 * table says the rest. Checked by apps/server/test/answer-cards.test.ts.
 */
export type AnswerCard<Id extends string> = Omit<AnswerComponent<Id>, "message" | "tests"> & {
  /**
   * K4: a part (M1), by its job's id. A tool's result alone is a gap of the four cards that are so now, never a way for
   * a new one. `message`: the whole message, found by the id the conversation itself gives in `field` (#724's spec).
   */
  message:
    | { kind: "part"; part: string }
    | { kind: "tool-result"; tool: string }
    | { kind: "message"; field: "meetingCardId" };
  /** F9: each test by its whole name; `none`: why there is no such test. */
  tests: Readonly<Record<TemplateLine | "T7" | "T8", readonly ComponentTest[] | { none: string }>>;
};

const SERVER = "apps/server/test/";
const WEB = "apps/web/test/";
const t = (file: string, test: string): ComponentTest => ({ file, test });

/** One test over every card but 토론's. */
const LATER_FAILURE = t(
  `${WEB}closed-screens.test.ts`,
  "%s: stays through a later failure and says so until read again; its first read's failure or a refusal stands in its place, and no later failure brings it back",
);
/** One test over the cards of `useJob`. */
const NO_STREAM = t(
  `${WEB}discussion-card.test.ts`,
  "실시간 연결이 아예 없으면 도는 동안 3초마다 다시 읽고, 끝나면 멈춘다",
);
/** One test each over every press of 예약 확인, 기억 확인 and 영상 만들기. */
const ANSWER_LOST = t(
  `${WEB}card-answers.test.ts`,
  "%s: done, its answer lost — read again, the card shows it done and nothing of the connection",
);
const LEFT_WAITING = t(
  `${WEB}card-answers.test.ts`,
  "%s: left before its answer, which is lost — come back to, the card is read anew and says nothing of before",
);
const NOT_WRITTEN = { none: "카드를 만들 때 시험을 두지 않았다" };

const RESEARCH_CARD: AnswerCard<"card.research"> = {
  id: "card.research",
  name: "깊이 조사",
  issue: 211,
  message: { kind: "part", part: "research" },
  values: "model",
  // Begun by the user's own button, one job to an answer.
  policy: { youth: "on", scheduled: "off", maxPerAnswer: 1, enforcedBy: "server", switchNames: [] },
  exceptions: [],
  tests: {
    T1: [
      t("e2e/deep-research.spec.ts", "plan card: edit and approve, live progress, then the verified report"),
      t(
        `${SERVER}research-cards.test.ts`,
        "shares the report with the card: live share, snapshot (only once the job ended) and a fork read its body",
      ),
    ],
    T2: [LATER_FAILURE],
    T3: NOT_WRITTEN,
    T4: [
      t(
        `${WEB}research-card.test.ts`,
        "says each sub-question's state in words for a screen reader (the icon is hidden from it)",
      ),
    ],
    T5: [
      t(`${SERVER}research.test.ts`, "lets a shared viewer read the card but not start, approve or stop"),
      t(
        `${SERVER}research-cards.test.ts`,
        "a plan the rescrub replaces while it awaits approval: failed (plan_failed), its version up, the card's GET and 승인 as a page sees them, the owner told",
      ),
    ],
    T6: [
      t(
        `${WEB}research-card.test.ts`,
        "a bad activity line is dropped on reading, never the whole job update",
      ),
    ],
    T7: [
      t(
        "e2e/deep-research.spec.ts",
        "중지 refused (409): the card reads the job again and says so; stopped meanwhile, it shows that",
      ),
      t(
        `${SERVER}research-cards.test.ts`,
        "C9 · a late stop and a late answer are refused with nothing changed",
      ),
    ],
    T8: [
      t("e2e/deep-research.spec.ts", "깊이 조사 카드는 대화로 돌아올 때마다 서버를 다시 읽는다"),
      NO_STREAM,
    ],
  },
};

const DISCUSSION_CARD: AnswerCard<"card.discussion"> = {
  id: "card.discussion",
  name: "토론",
  issue: 665,
  message: { kind: "part", part: "research" },
  values: "model",
  policy: {
    youth: "on",
    scheduled: "off",
    maxPerAnswer: 1,
    enforcedBy: "server",
    switchNames: ["DISCUSSION_ENABLED"],
  },
  exceptions: [],
  tests: {
    T1: [
      t(
        "e2e/discussion.spec.ts",
        "from the topic to the record: the plan edited and approved, each text as it is written, folded by nobody but the reader",
      ),
      t(
        "e2e/discussion.spec.ts",
        "a new chat starts with a 토론; 390 and 1280 px wide, nothing is wider than the screen (C20)",
      ),
      t(
        "e2e/discussion.spec.ts",
        "자료를 먼저 모으기: what is looked for edited, what is found under its number, and gone to from a text that names it (#721 C14–C18)",
      ),
      t(
        "e2e/discussion.spec.ts",
        "with files (#721 C19, C20): refused, both stay in the composer; started, the card says how many, never which",
      ),
    ],
    T2: [
      t(
        "e2e/discussion.spec.ts",
        "without a closing, a person without a first thought, no document: each is said",
      ),
      t(
        "e2e/discussion.spec.ts",
        "nothing found: ended before anyone writes, and said so; 주어진 것만으로 then goes as ever (#721 C14, C17)",
      ),
      t(
        `${SERVER}discussion.test.ts`,
        "one that cannot be read is said to be, and they go on — with none of them read too",
      ),
    ],
    T3: NOT_WRITTEN,
    // Its fields and buttons, each found by its role and name.
    T4: [
      t(
        "e2e/discussion.spec.ts",
        "asked back once, the answer makes a new plan; an edit undone; people who cannot be are not approved; 취소",
      ),
    ],
    T5: [
      t(`${WEB}discussion-card.test.ts`, "shared with someone: read, no button, nothing of being off (C17)"),
      t(
        `${SERVER}discussion.test.ts`,
        "a known value is not kept; one registered later leaves the card, the message and the document, the rest stays",
      ),
      t(
        `${SERVER}discussion.test.ts`,
        "who it is shared with sees what was gathered and its addresses, never what is being read now",
      ),
    ],
    // Names of people, or lines to look for, that cannot be: said why, and not approved.
    T6: [
      t(
        `${WEB}discussion-card.test.ts`,
        "gathered first unless the reader says not to, and what is looked for as they write it (#721 C14)",
      ),
      t(
        "e2e/discussion.spec.ts",
        "asked back once, the answer makes a new plan; an edit undone; people who cannot be are not approved; 취소",
      ),
    ],
    T7: [
      t(
        "e2e/discussion.spec.ts",
        "approved as it is and refused (400): the card stays, asks for the people again, and they can be written",
      ),
    ],
    T8: [t("e2e/discussion.spec.ts", "토론 카드는 화면에 돌아올 때마다 서버를 다시 읽는다"), NO_STREAM],
  },
};

const SCHEDULE_CARD: AnswerCard<"card.schedule"> = {
  id: "card.schedule",
  name: "예약 확인",
  issue: 55,
  message: { kind: "tool-result", tool: "schedule_create" },
  values: "model",
  policy: { youth: "on", scheduled: "on", maxPerAnswer: null, enforcedBy: null, switchNames: [] },
  exceptions: [],
  tests: {
    T1: [t("e2e/schedules.spec.ts", "대화에서 예약 만들기: 확인 카드 → 만들기 → 예약 화면")],
    T2: [LATER_FAILURE],
    T3: NOT_WRITTEN,
    T4: NOT_WRITTEN,
    T5: [
      t(
        `${SERVER}schedule-ui.test.ts`,
        "proposes without creating; only the owner sees and confirms the card; confirm makes one schedule, once",
      ),
    ],
    T6: [
      t(
        `${SERVER}schedule-ui.test.ts`,
        "the tool refuses what create would refuse, and proposes only into the run's own conversation",
      ),
    ],
    T7: [
      t(
        `${SERVER}schedule-ui.test.ts`,
        "proposes without creating; only the owner sees and confirms the card; confirm makes one schedule, once",
      ),
      t(
        "e2e/schedules.spec.ts",
        "확인 카드: 그사이 기본값이 바뀌면 새로 고친 카드를 보이고 다시 눌러야 만든다 (review #108)",
      ),
      ANSWER_LOST,
    ],
    T8: [LEFT_WAITING],
  },
};

const MEMORY_CARD: AnswerCard<"card.memory"> = {
  id: "card.memory",
  name: "기억 확인",
  issue: 145,
  message: { kind: "tool-result", tool: "memory_propose" },
  values: "model",
  policy: { youth: "on", scheduled: "off", maxPerAnswer: null, enforcedBy: null, switchNames: [] },
  exceptions: [],
  tests: {
    T1: [t("e2e/memory-tool.spec.ts", "기억해줘 → 카드 → 반영 / 거절, 그리고 수동 편집 뒤 만료")],
    T2: [
      LATER_FAILURE,
      t("e2e/memory-tool.spec.ts", "출처 대화를 지우면 열린 카드도 글과 버튼을 감춘다 (spec §10.3)"),
    ],
    T3: NOT_WRITTEN,
    T4: NOT_WRITTEN,
    T5: [
      t(
        `${SERVER}memory-tool.test.ts`,
        "a shared viewer never sees the card: no proposal id in their view, and the card API is 403 (admin too)",
      ),
      t(
        `${SERVER}memory-tool.test.ts`,
        "not offered in scheduled runs (skill scope) nor callable in a schedule conversation",
      ),
    ],
    T6: [t(`${SERVER}memory-tool.test.ts`, "an unknown item id refuses the whole request (format, spec §4)")],
    T7: [
      t(`${SERVER}memory-tool.test.ts`, "거절 → never applied (and cannot be accepted afterwards)"),
      t(
        `${SERVER}memory-tool.test.ts`,
        "card → manual edit → 반영: the card expires (다시 요청해 주세요), the edit stays",
      ),
      ANSWER_LOST,
    ],
    T8: [LEFT_WAITING],
  },
};

const VIDEO_CARD: AnswerCard<"card.video"> = {
  id: "card.video",
  name: "영상 만들기",
  issue: 238,
  message: { kind: "tool-result", tool: "video_generate" },
  values: "model",
  policy: {
    youth: "on",
    scheduled: "off",
    // The admin may set another number.
    maxPerAnswer: MEDIA_LIMITS.perRunDefaults.video,
    enforcedBy: "server",
    switchNames: ["kinds.video"],
  },
  exceptions: [],
  tests: {
    T1: [
      t(
        "e2e/media-admin.spec.ts",
        "stage 3: a video card is approved, follows its job and plays the video in place; offline it waits",
      ),
      t(
        "e2e/media-admin.spec.ts",
        "stage 3: a video from a picture — approved only with the picture on show, which fits a phone",
      ),
      t(
        "e2e/media-admin.spec.ts",
        "stage 3: a video card's length is chosen on a phone — its bound with it, and the chosen one is made",
      ),
    ],
    T2: [LATER_FAILURE],
    T3: [
      t(
        `${SERVER}media-video.test.ts`,
        "an approval that does not name the picture, or names another, is refused: the card stays and can be approved",
      ),
    ],
    T4: NOT_WRITTEN,
    T5: [
      t(
        `${SERVER}media-video.test.ts`,
        "a prompt carrying a known secret makes no card; one registered after the card ends it unsent",
      ),
      t(
        `${SERVER}media-video.test.ts`,
        "a picture that may not go makes no card; one that may not go any more ends its card, whatever else changed",
      ),
    ],
    T6: [
      t(
        `${SERVER}media-video.test.ts`,
        "resolution: 720p by default (else the lowest), ≤ 1080p only; aspect ratio: 16:9 by default, listed only",
      ),
      t(
        `${SERVER}media-video.test.ts`,
        "the tool makes a card only — no reservation, no POST; the defaults and the bound are on it",
      ),
      t(
        `${WEB}card-answers.test.ts`,
        "영상 with a picture: 승인 waits until the picture is on show, and says why; 닫기 does not wait",
      ),
    ],
    T7: [
      t(
        `${SERVER}media-video.test.ts`,
        "double approval: the second (same version) is refused, one POST only; dismiss needs the version too",
      ),
      t(`${SERVER}media-video.test.ts`, "the same approval twice at once: one request goes"),
      t(
        `${SERVER}media-video.test.ts`,
        "C2, C3: a length chosen: the card and its bound change, nothing is asked outside or reserved; approved, it is what goes",
      ),
      ANSWER_LOST,
    ],
    T8: [
      t(
        `${WEB}video-card.test.ts`,
        "review r1: polls without EventSource (or after the stream failed), waiting cards now and then, ended never",
      ),
    ],
  },
};

const COMPOSE_CARD: AnswerCard<"card.compose"> = {
  id: "card.compose",
  name: "영상 합치기",
  issue: 238,
  message: { kind: "tool-result", tool: "compose_video" },
  values: "model",
  policy: {
    youth: "on",
    scheduled: "off",
    maxPerAnswer: MEDIA_LIMITS.composePerRunDefault,
    enforcedBy: "server",
    switchNames: ["composeEnabled"],
  },
  exceptions: [],
  tests: {
    T1: [
      t(
        "e2e/media-admin.spec.ts",
        "stage 4: the admin's switch, then a composition's card: progress, the player and its subtitle track",
      ),
    ],
    T2: [LATER_FAILURE],
    T3: NOT_WRITTEN,
    T4: NOT_WRITTEN,
    T5: [
      t(
        `${SERVER}media-compose.test.ts`,
        "refuses inputs that are not this conversation's, of the wrong kind, a secret, a bad timeline — before anything",
      ),
    ],
    T6: [t(`${SERVER}media-compose.test.ts`, "refuses what does not hold, saying where (review R1, R5)")],
    T7: { none: "누르는 일이 없다" },
    T8: [
      t(
        `${WEB}compose-card.test.ts`,
        "keeps the newer state; polls only without a live stream and never once ended",
      ),
    ],
  },
};

const MEETING_CARD: AnswerCard<"card.meeting"> = {
  id: "card.meeting",
  name: "회의",
  issue: 724,
  message: { kind: "message", field: "meetingCardId" },
  values: "model",
  // Begun by the user's own button, one to a conversation.
  policy: {
    youth: "on",
    scheduled: "off",
    maxPerAnswer: 1,
    enforcedBy: "server",
    switchNames: ["meeting.enabled"],
  },
  exceptions: [],
  tests: {
    T1: [
      t(
        "e2e/meeting-system.spec.ts",
        "#724 C1, C2, C7, C9: 🎙️ 회의 in a used conversation — refused, cancelled and started with what is written and attached kept; its card at once, nothing before it to change",
      ),
      t(
        "e2e/meeting-system.spec.ts",
        "#724 C1, C2, C3 at 390 px: from the conversation's menu; a microphone refused asks the server for nothing; the card fits, its words unfolded while it records",
      ),
    ],
    T2: [
      t(
        `${WEB}meeting-stream.test.ts`,
        "the look is the standard read: its refusal stops (and says why), anything else reconnects (replan after r3)",
      ),
    ],
    // As a version from before the card reads it: one line of text.
    T3: [
      t(
        `${SERVER}meetings-in-conversation.test.ts`,
        "a new conversation's meeting has its card too; an older meeting has none, and its words are changed as before",
      ),
    ],
    T4: NOT_WRITTEN,
    T5: [
      t(
        `${SERVER}meetings-in-conversation.test.ts`,
        "from then on it is its owner's only: no share, no copy, no public link of it or its documents — but the minutes'",
      ),
      t(
        `${SERVER}meetings-live.test.ts`,
        "a secret said across two segments, registered later: masked in the stream, the tool and the note alike",
      ),
    ],
    // The one value written by hand, a speaker's name: refused by the server in a meeting with its card; said why on the
    // page in the panel of a meeting without one (the card's own part, `SpeakerNames`).
    T6: [
      t(
        `${SERVER}meetings-names.test.ts`,
        "written, corrected, cleared: the panel, the tool and a note with the lines say the same; not before the end",
      ),
      t(
        "e2e/meeting-names.spec.ts",
        "written, corrected, cleared: one request a save; the last translation before its answer takes nothing away (C9–C12)",
      ),
    ],
    T7: [
      t(
        "e2e/meeting-system.spec.ts",
        "#724 C2, C5: refused after it was left — why, in the bar's place; its answer lost — said so, and its card stops it",
      ),
      t(
        `${SERVER}meetings-final.test.ts`,
        "R10: 회의록 다시 만들기 — the failed attempt seen starts the next (its own key); twice is safe; done and stopped refuse",
      ),
    ],
    T8: [
      t(
        "e2e/meeting-system.spec.ts",
        "#724 C2, C5: left while it starts — it records, the bar says so on every screen and brings back; out of the card's sight too; ended from there",
      ),
      t(
        `${WEB}meeting-stream.test.ts`,
        "reconnects after 1 → 3 → 9 → 30 s (then 30 s), back to 1 s once an event came",
      ),
    ],
  },
};

/** The cards, in the order of the document's table. A new one is listed here, and has its column there, first. */
export const ANSWER_CARDS = [
  RESEARCH_CARD,
  DISCUSSION_CARD,
  SCHEDULE_CARD,
  MEMORY_CARD,
  VIDEO_CARD,
  COMPOSE_CARD,
  MEETING_CARD,
] as const;
