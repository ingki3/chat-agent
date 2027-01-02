import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { environmentManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  DISCUSSION_FAILURE_TEXT,
  ResearchErrorCode,
  type DiscussionAnswer,
  type DiscussionAsk,
  type DiscussionJob,
  type DiscussionMaterial,
  type DiscussionTurn,
  type ResearchJob,
  type RuntimeOption,
} from "@agentlee/shared";
import { ApiError, discussion, DISCUSSION_OFF_TEXT, research } from "../src/api.js";
import { DiscussionCard } from "../src/chat/DiscussionCard.js";
import {
  askErrorText,
  discussionOff,
  LONG_TEXT,
  NOT_CLAUDE_TEXT,
  topicOff,
  UNKNOWN_TEXT,
} from "../src/chat/discussion.js";
import { ResearchCard } from "../src/chat/ResearchCard.js";
import { FakeElement, stage } from "./helpers/fake-page.js";

/** 토론 (#665): whether one may be started (C1, C21), and the card of a job as it stands (C2, C10, C13–C15, C17). */
const PEOPLE = [
  { id: "p1", name: "가람", care: "값", against: false },
  { id: "p2", name: "나루", care: "시간", against: false },
  { id: "p3", name: "다온", care: "자리", against: true },
];
const turn = (person: string, round: 1 | 2 | 3, over: Partial<DiscussionTurn> = {}): DiscussionTurn => ({
  person,
  round,
  status: "done",
  line: `${person}-${round} 줄임`,
  body: `${person}-${round} 본문`,
  changed: "",
  objection: "",
  ...over,
});
/** 가람 asks 나루 and says a word more; 나루 asks 가람 and 다온; 다온 asks nobody. */
const ASKS: DiscussionAsk[] = [
  {
    person: "p1",
    status: "done",
    parts: [
      { to: [], text: "가람의 한마디" },
      { to: ["p2"], text: "@나루: 가람의 질문" },
    ],
  },
  {
    person: "p2",
    status: "done",
    parts: [
      { to: ["p1"], text: "@가람: 나루의 질문" },
      { to: ["p3"], text: "@다온: 나루의 두 번째 질문" },
    ],
  },
  { person: "p3", status: "done", parts: [{ to: [], text: "다온은 묻지 않는다" }] },
];
/** What is looked for first, and what was found (#721 C14, C16). */
const GATHER = "선반의 값\n이웃집의 사례";
const ITEMS: DiscussionMaterial["items"] = [
  {
    claim: "선반의 값은 다르다",
    quote: "값이 세 배까지 차이 난다",
    title: "값 비교",
    site: "가나다 신문",
    url: "https://a.test/1",
    publishedAt: "2026-10-02",
  },
  {
    claim: "다른 말",
    quote: "다른 구절",
    title: "다른 자료",
    site: "다른 누리집",
    url: "https://b.test/2",
    publishedAt: null,
  },
];
const ANSWERS: DiscussionAnswer[] = [
  { person: "p1", status: "done", parts: [{ q: "p2-1", text: "가람의 답" }] },
  { person: "p2", status: "done", parts: [{ q: "p1-2", text: "나루의 답" }] },
  { person: "p3", status: "done", parts: [{ q: "p2-2", text: "다온의 답" }] },
];
const job = (over: Partial<DiscussionJob> = {}): DiscussionJob => ({
  kind: "discussion",
  id: "j1",
  conversationId: "c1",
  messageId: "m1",
  status: "done",
  question: "주제",
  clarify: null,
  plan: { title: "작은 부엌", mode: "analyze", people: PEOPLE, estimateMinutes: 2 },
  turns: ([1, 3] as const).flatMap((r) => PEOPLE.map((p) => turn(p.id, r))),
  asks: ASKS,
  answers: ANSWERS,
  closing: true,
  document: true,
  errorCode: null,
  createdAt: 0,
  approvedAt: 1000,
  deadlineAt: 901_000,
  endedAt: 126_000,
  version: 3,
  owned: true,
  open: true,
  ...over,
});
/** One from before people asked each other. */
const old = (over: Partial<DiscussionJob> = {}) =>
  job({
    turns: ([1, 2, 3] as const).flatMap((r) => PEOPLE.map((p) => turn(p.id, r))),
    asks: null,
    answers: null,
    ...over,
  });
/** The first `n` of everyone's texts are written, in the order they are; the next is being written. */
const upTo = (n: number, over: Partial<DiscussionJob> = {}): DiscussionJob => {
  let i = 0;
  const cut = <T extends { status: DiscussionTurn["status"] }>(t: T, empty: Partial<T>): T => {
    const k = i++;
    return k < n ? t : { ...t, ...empty, status: k === n ? "running" : "waiting" };
  };
  const none = { line: "", body: "", changed: "", objection: "" };
  const firsts = job()
    .turns.slice(0, 3)
    .map((t) => cut(t, none));
  const asks = ASKS.map((a) => cut(a, { parts: [] }));
  const answers = ANSWERS.map((a) => cut(a, { parts: [] }));
  const last = job()
    .turns.slice(3)
    .map((t) => cut(t, none));
  return job({
    status: "researching",
    endedAt: null,
    version: 3 + n,
    turns: [...firsts, ...last],
    asks,
    answers,
    ...over,
  });
};
/** … and it was ended there, as the server tells of it: what was being written is not, what was not begun waits still. */
const endedAt = (j: DiscussionJob, over: Partial<DiscussionJob> = {}): DiscussionJob => {
  const cut = <T extends { status: DiscussionTurn["status"] }>(t: T): T =>
    t.status === "running" ? { ...t, status: "missing" } : t;
  return {
    ...j,
    status: "stopped",
    endedAt: 60_000,
    version: j.version + 1,
    document: false,
    closing: false,
    turns: j.turns.map(cut),
    asks: j.asks && j.asks.map(cut),
    answers: j.answers && j.answers.map(cut),
    ...over,
  };
};
const words = (html: string) => html.replace(/<[^>]*>/g, "");
const render = (j: DiscussionJob) => {
  const client = new QueryClient();
  client.setQueryData(["research", j.id], j);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(DiscussionCard, { jobId: j.id })),
  );
};
const BUTTONS = /discussion-(approve|edit|cancel|stop)|aria-label="(종류|확인 질문에 답하기)"/;

describe("discussionOff: on only once the server said so (C21)", () => {
  const claude = (discussion?: boolean) =>
    [
      { runtime: "claude-code", models: [], needsConnection: false, connections: [], discussion },
    ] as RuntimeOption[];
  const codex = [
    { runtime: "codex", models: [], needsConnection: false, connections: [] },
  ] as unknown as RuntimeOption[];
  it.each([
    ["said on", { data: claude(true), isError: false }, undefined, null],
    ["… in a Codex conversation", { data: claude(true), isError: false }, "codex", NOT_CLAUDE_TEXT],
    ["said off", { data: claude(false), isError: false }, "claude-code", DISCUSSION_OFF_TEXT],
    ["not said", { data: claude(), isError: false }, "claude-code", DISCUSSION_OFF_TEXT],
    ["no Claude to use", { data: codex, isError: false }, "claude-code", DISCUSSION_OFF_TEXT],
    ["not read yet", { data: undefined, isError: false }, "claude-code", UNKNOWN_TEXT],
    ["the read failed", { data: undefined, isError: true }, "claude-code", UNKNOWN_TEXT],
    ["… after one that said on", { data: claude(true), isError: true }, "claude-code", UNKNOWN_TEXT],
  ])("%s", (_, usable, runtime, why) => expect(discussionOff(usable, runtime)).toBe(why));
  it("its topic: 2,000 characters at most", () => {
    expect(topicOff("가".repeat(2000) + " ")).toBeNull();
    expect(topicOff("가".repeat(2001))).toBe(LONG_TEXT);
  });
  it("a refusal says 토론 of a 토론, and 깊이 조사's own words of a 깊이 조사", () => {
    const e = (code: string) => new ApiError(409, code);
    expect(askErrorText("discussion", e("discussion_off"))).toBe(DISCUSSION_OFF_TEXT);
    expect(askErrorText("discussion", e("research_busy"))).toContain("진행 중인 토론이나 깊이 조사가");
    expect(askErrorText("research", e("research_busy"))).toBe(
      "진행 중인 깊이 조사가 있어요. 끝나거나 멈춘 뒤에 시작하세요.",
    );
    expect(askErrorText("discussion", e("not_found"))).toBe("찾을 수 없어요.");
    // A file it was to start with (#721 C19): as of a 깊이 조사.
    expect(askErrorText("discussion", e("invalid_attachment"))).toBe(
      askErrorText("research", e("invalid_attachment")),
    );
  });
});

describe("the card", () => {
  it("first seen over: what changed alone, and of each stage its name and how many (#721 C9)", () => {
    const html = render(job());
    expect(words(html)).toMatch(
      /첫 의견 3개펼치기질문 3개펼치기답 3개펼치기고쳐 쓴 의견 3개펼치기달라진 점접기가가람/,
    );
    for (const s of ["본문", "의 질문", "의 답"]) expect(html).not.toContain(s);
    expect(html).toContain("세 사람 · 질문 3개 · 답 3개 · 2분 05초");
    expect(html).toContain("모두 펼치기");
    expect(html).not.toContain("토론 기록 문서를 만들지 못했어요");
  });
  it("what changed: the first line beside the one now, who moved and who stayed, and how many did (#721 C6)", () => {
    const html = render(
      job({
        turns: [
          ...job().turns.slice(0, 3),
          turn("p1", 3, { changed: "@나루의 말에 값을 낮췄다", objection: "그래도 비싸다" }),
          turn("p2", 3, { changed: "없음. 바꿀 말이 없었다" }),
          turn("p3", 3),
        ],
      }),
    );
    const said = html.split('data-stage="changed"')[1]!;
    const each = said.split("<li").slice(1).map(words);
    expect(words(said)).toContain("달라진 점 · 셋 가운데 하나가 달라졌어요");
    expect(each[0]).toContain(
      "달라졌어요처음p1-1 줄임지금p1-3 줄임달라진 점@나루의 말에 값을 낮췄다끝까지 남는 반대그래도 비싸다",
    );
    expect(said).toContain('<span class="discussion-at">@나루</span>의 말에');
    expect(each[1]).toContain("그대로예요처음p2-1 줄임지금p2-3 줄임달라진 점없음. 바꿀 말이 없었다");
    // Who wrote nothing of it is said to have moved no more than to have stayed.
    expect(each[2]).toContain(
      "처음p3-1 줄임지금p3-3 줄임달라진 점적지 않았어요끝까지 남는 반대적지 않았어요",
    );
    expect(each[2]).not.toMatch(/졌어요|그대로/);
  });
  it("… the revised opinion not written: the first line stays, and that it is not there (#721 C6)", () => {
    const html = render(
      job({
        turns: job().turns.map((t) =>
          t.person === "p2" && t.round === 3 ? turn("p2", 3, { status: "missing", line: "", body: "" }) : t,
        ),
      }),
    );
    expect(words(html)).toContain("처음p2-1 줄임지금고쳐 쓰지 못했어요");
    expect(words(html)).not.toMatch(/처음p2-1 줄임지금고쳐 쓰지 못했어요달라진 점/);
  });
  it("ended before anyone revised: every first line is there to read, last, and not among the first opinions (#721 C6, C10)", () => {
    for (const j of [endedAt(upTo(4)), endedAt(upTo(7), { status: "failed", errorCode: "runtime_error" })]) {
      const [, before, said] = /^(.*)data-stage="changed"(.*)$/s.exec(render(j))!;
      expect(before).not.toContain("줄임");
      for (const p of PEOPLE) expect(words(said!)).toContain(`처음${p.id}-1 줄임지금고쳐 쓰지 못했어요`);
      expect(said).not.toContain("data-stage=");
      expect(words(said!)).not.toMatch(/달라졌어요|그대로|적지 않았어요/);
    }
    // One whose first opinion was not finished has no line; without any there is nothing to set beside.
    const early = words(render(endedAt(upTo(1))).split('data-stage="changed"')[1]!);
    expect(early).toContain("처음p1-1 줄임지금고쳐 쓰지 못했어요");
    expect(early.match(/첫 의견을 쓰지 못해 빠졌어요/g)).toHaveLength(2);
    expect(render(endedAt(upTo(0)))).not.toContain('data-stage="changed"');
  });
  it("still going: in the order of the people, as far as they are over, then who is writing and how many after (#721 C8)", () => {
    const all = [
      "p1-1 본문",
      "p2-1 본문",
      "p3-1 본문",
      "가람의 한마디",
      "@나루: 가람의 질문",
      "@가람: 나루의 질문",
    ];
    const html = words(render(upTo(5)));
    const at = all.map((s) => html.indexOf(s));
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(html).toContain("다온쓰고 있어요");
    expect(html).not.toContain("뒤에");
    expect(html).toContain("묻기 (2/3) · ");
    expect(render(upTo(5))).toContain("discussion-stop");
    // One who is over sooner waits for the one before.
    const sooner = upTo(3);
    sooner.asks![1] = ASKS[1]!;
    const held = words(render(sooner));
    expect(held).toContain("가람쓰고 있어요 (뒤에 2명)");
    expect(held).not.toContain("나루의 질문");
    // What changed is there once everyone has revised.
    expect(render(upTo(11))).not.toContain('data-stage="changed"');
    const closing = render(upTo(12, { status: "writing" }));
    expect(closing).toContain('data-stage="changed"');
    expect(words(closing)).toContain("정리를 쓰고 있어요");
  });
  it("an answer stands under its question, and a question without one says why (#721 C4)", () => {
    const many = Array.from({ length: 7 }, (_, i) => ({ to: ["p1"], text: `@가람: 물음${i + 1}` }));
    const html = words(
      render(
        upTo(9, {
          asks: [
            { person: "p1", status: "done", parts: [{ to: ["p2"], text: "@나루: 못 받은 물음" }] },
            { person: "p2", status: "done", parts: many.slice(0, 4) },
            { person: "p3", status: "done", parts: many.slice(4) },
          ],
          answers: [
            {
              person: "p1",
              status: "done",
              parts: [
                { q: null, text: "고마워요." },
                { q: "p3-1", text: "답 2: 둘" },
              ],
            },
            { person: "p2", status: "missing", parts: [] },
            { person: "p3", status: "done", parts: [] },
          ],
        }),
      ).split('data-stage="answer"')[1]!,
    );
    expect(html).toContain("고마워요.질문 2다온@가람: 물음5답 2: 둘");
    expect(html).toContain("질문 1나루@가람: 물음1따로 답하지 않았어요");
    expect(html.match(/따로 답하지 않았어요/g)).toHaveLength(5);
    expect(html).toContain("질문 7나루@가람: 물음4질문이 많아 답하지 못했어요");
    expect(html).toContain("질문 1가람@나루: 못 받은 물음답을 쓰지 못했어요");
    expect(html).toContain("다온받은 질문이 없었어요");
  });
  it.each<[string, (n: number) => { name: string; no?: number }]>([
    ["one of several", (no) => ({ name: "이름", no })],
    ["one alone", (n) => ({ name: `이름${n}` })],
  ])("a name stands by itself: no words of the card in one text with it (#721 C12): %s", (_, of) => {
    const people = PEOPLE.map((p, i) => ({ ...p, ...of(i + 1) }));
    const shown = people.map((p) => (p.no ? `${p.name} ${p.no}` : p.name));
    const plan = { title: "작은 부엌", mode: "analyze" as const, people, estimateMinutes: 2 };
    // The texts have no name in them. Everyone is written of: 다온 is asked nothing, 가람 more than is answered.
    const asks: DiscussionAsk[] = [
      { person: "p1", status: "done", parts: [{ to: ["p2"], text: "물음" }] },
      { person: "p2", status: "done", parts: [{ to: ["p1"], text: "물음" }] },
      { person: "p3", status: "done", parts: [{ to: [], text: "없어요" }] },
    ];
    const answers: DiscussionAnswer[] = [
      { person: "p1", status: "done", parts: [{ q: "p2-1", text: "답" }] },
      { person: "p2", status: "done", parts: [] },
      { person: "p3", status: "done", parts: [] },
    ];
    const lost = { status: "missing" as const, line: "", body: "" };
    const cards = [
      ...Array.from({ length: 13 }, (_, n) => upTo(n)),
      upTo(12, { status: "writing" }),
      endedAt(upTo(8)),
      job({ turns: job().turns.map((t) => (t.person === "p2" ? { ...t, ...lost } : t)), status: "writing" }),
      old({ status: "writing" }),
      job({ status: "awaiting_approval", turns: [], approvedAt: null, endedAt: null }),
    ].map((j) => {
      const parts = <T extends { person: string; status: string }>(now: T[] | null, all: T[]) =>
        now && now.map((a, i) => (a.status === "done" ? all[i]! : a));
      return render({ ...j, plan, asks: parts(j.asks, asks), answers: parts(j.answers, answers) });
    });
    const seen = new Set<string>();
    for (const html of cards) {
      for (const text of html.split(/<[^>]*>/))
        for (const name of shown)
          if (text.includes(name)) {
            expect(text).toBe(name);
            seen.add(name);
          }
      // … nor in what is read out alone.
      for (const [, said] of html.matchAll(/ (?:aria-[a-z]+|title|alt)="([^"]*)"/g))
        expect(said).not.toContain("이름");
    }
    expect([...seen]).toEqual(expect.arrayContaining(shown));
    for (const said of ["받은 질문이 없었어요", "쓰고 있어요 (뒤에 2명)", "질문 1"])
      expect(
        cards.some((html) => html.includes(`>${said}<`)),
        said,
      ).toBe(true);
  });
  it("who asked nobody is said so, and what they wrote stays (#721 C3)", () => {
    const html = words(render(upTo(6)));
    expect(html.match(/아무에게도 묻지 않았어요/g)).toHaveLength(1);
    expect(html).toContain("다온은 묻지 않는다아무에게도 묻지 않았어요");
  });
  it("without a first opinion: by name, and out of what comes after (C15)", () => {
    const missing = <T extends { person: string }>(list: T[], empty: object) =>
      list.map((t) => (t.person === "p2" ? { ...t, ...empty, status: "missing" as const } : t));
    const html = words(
      render(
        upTo(12, {
          turns: missing(job().turns, { line: "", body: "" }),
          asks: missing(ASKS, { parts: [] }),
          answers: missing(ANSWERS, { parts: [] }),
          status: "writing",
        }),
      ),
    );
    expect(html.match(/첫 의견을 쓰지 못해 빠졌어요/g)).toHaveLength(4);
    expect(html.match(/나루 첫 의견쓰지 못했어요/g)).toHaveLength(1);
  });
  it("one from before people asked each other: read as it was, arguing as the same chat (#721 C10)", () => {
    const turns = old().turns.map((t) =>
      t.round === 3 && t.person === "p1" ? { ...t, changed: "값을 낮췄다" } : t,
    );
    const html = words(render(old({ turns })));
    expect(html).toMatch(
      /첫 의견 3개펼치기서로 따진 것 3개펼치기고쳐 쓴 의견 3개펼치기달라진 점 · 셋 가운데 하나가 달라졌어요접기/,
    );
    expect(html).toContain("처음p1-1 줄임지금p1-3 줄임바꾼 것값을 낮췄다");
    expect(html).toContain("세 사람 · 글 9개 · 2분 05초");
    expect(html).not.toMatch(/묻기|답하기|질문/);
    // … and one that was going when the server was made new.
    const left = old({
      status: "failed",
      errorCode: "server_restart",
      turns: old().turns.map((t, i) => (i < 4 ? t : { ...t, status: "missing" as const })),
    });
    expect(words(render(left))).toMatch(
      /서버 재시작으로 중단됐어요\..*첫 의견 3개펼치기서로 따진 것 1개펼치기/,
    );
  });
  it.each(["stopped", "failed"] as const)("%s: why, and what was written stays (C17)", (status) => {
    const gone = <T extends object>(t: T) => ({ ...t, status: "waiting" as const });
    const turns = job().turns.map((t, i) =>
      i < 2 ? t : i < 3 ? { ...t, status: "missing" as const } : gone(t),
    );
    const html = render(
      job({
        status,
        errorCode: status === "failed" ? "no_findings" : null,
        turns,
        asks: ASKS.map((a) => ({ ...gone(a), parts: [] })),
        answers: ANSWERS.map((a) => ({ ...gone(a), parts: [] })),
      }),
    );
    expect(html).toContain(`${DISCUSSION_FAILURE_TEXT[status === "failed" ? "no_findings" : "stopped"]}.`);
    expect(html).toContain("첫 의견 2개");
    expect(html).not.toContain('data-stage="ask"');
    expect(html).not.toMatch(BUTTONS);
  });
  it("failed with no first thought finished: whose they were, each not written; not of one never approved (C15)", () => {
    const none = {
      errorCode: "usage_limit" as const,
      turns: job().turns.map((t) => ({ ...t, status: "missing" as const })),
      asks: ASKS.map((a) => ({ ...a, status: "missing" as const, parts: [] })),
      answers: ANSWERS.map((a) => ({ ...a, status: "missing" as const, parts: [] })),
    };
    const html = render(job({ ...none, status: "failed" }));
    for (const p of PEOPLE) expect(html).toContain(`<strong>${p.name}</strong>`);
    expect(html.match(/>쓰지 못했어요</g)).toHaveLength(3);
    expect(html).not.toContain('data-stage="ask"');
    for (const status of ["failed", "cancelled"] as const) {
      const before = render(job({ ...none, status, approvedAt: null }));
      expect(before).not.toContain("쓰지 못했어요");
      expect(before).not.toContain("가람");
    }
  });
  it("each failure has its words", () => {
    for (const code of ResearchErrorCode.options)
      expect(render(job({ status: "failed", errorCode: code, turns: [] }))).toContain(
        DISCUSSION_FAILURE_TEXT[code],
      );
  });
  it("done without the record document: the card says so (C14)", () => {
    expect(render(job({ document: false }))).toContain(
      "토론 기록 문서를 만들지 못했어요. 글은 여기서 모두 읽을 수 있어요.",
    );
  });

  const gathered = (over: Partial<DiscussionMaterial> = {}): Partial<DiscussionJob> => ({
    plan: { ...job().plan!, gather: GATHER },
    approvedAt: Date.UTC(2026, 9, 3, 1, 2),
    material: { status: "done", after: 60, items: ITEMS, found: 0b110, cut: false, ...over },
  });
  /** Each thing that was gathered, as it is read. */
  const materials = (html: string) =>
    [...html.matchAll(/<li class="discussion-material".*?<\/li>/gs)].map((m) => m[0]);
  it("what was gathered: its number, what it says, the passage, where it is from with its address and its day, each by itself; when, and what was not found (#721 C16, C17)", () => {
    const over = words(render(job(gathered())));
    expect(over).toContain("세 사람 · 자료 2개 · 질문 3개");
    expect(over).toContain("자료 2개펼치기");
    const html = render(upTo(1, gathered()));
    const [one, two] = materials(html);
    /** Each text by itself, as the elements hold them. */
    const texts = (html: string) => html.split(/<[^>]*>/).filter(Boolean);
    expect(texts(one!.replace("자료 <!-- -->1", "자료 1"))).toEqual([
      "자료 1",
      "선반의 값은 다르다",
      "값이 세 배까지 차이 난다",
      "값 비교",
      "가나다 신문",
      "2026-10-02",
      "https://a.test/1",
    ]);
    expect(one).toContain('<a href="https://a.test/1" target="_blank" rel="noopener noreferrer">값 비교</a>');
    expect(texts(two!).slice(-3)).toEqual(["다른 누리집", "날짜 없음", "https://b.test/2"]);
    const all = (html: string) => texts(/<div class="discussion-gathered".*?<\/section>/s.exec(html)![0]);
    expect(all(html)).toEqual(["모은 때", "2026-10-03 10:03 KST", "찾지 못한 것", "이웃집의 사례"]);
    const of = (found: number, gather = "하나\n둘\n셋") =>
      all(render(upTo(1, { ...gathered({ found }), plan: { ...job().plan!, gather } }))).slice(2);
    expect(of(0b1010)).toEqual(["찾지 못한 것", "하나", "셋"]);
    // By now other lines than were looked for: none is named for another.
    expect(of(0b1010, "[숨김]\n셋")).toEqual(["2가지를 찾지 못했어요."]);
    // Gathered with nothing said to look for, or a number that says nothing.
    for (const none of [0b1, 0, 64]) expect(of(none)).toEqual([]);
    expect(all(render(upTo(1, gathered({ cut: true, found: 0b111 })))).slice(2)).toEqual([
      "모으다가 끊겨서 그때까지 확인한 것만 썼어요.",
    ]);
    // An address with a part of it masked goes nowhere, nor one that is no page's.
    for (const url of ["https://a.test/?q=[숨김]", "javascript:alert(1)"]) {
      const [only] = materials(render(upTo(1, gathered({ items: [{ ...ITEMS[0]!, url }] }))));
      expect(only).not.toContain("<a");
      expect(words(only!)).toContain("값 비교");
    }
  });
  it("its words are words too, never markup, and no name or number in them is marked (#721 C16)", () => {
    const bad = "<img src=x> **값** @나루 [자료 1]";
    const item = { ...ITEMS[0]!, claim: bad, quote: bad, title: bad, site: bad };
    const [only] = materials(render(upTo(1, gathered({ items: [item] }))));
    expect(only!.match(/&lt;img src=x&gt; \*\*값\*\* @나루 \[자료 1\]/g)).toHaveLength(4);
    expect(only).not.toMatch(/<img|<button|discussion-at/);
  });
  it("`[자료 2]` is pressed wherever it stands in someone's words; a number of nothing is words (#721 C16)", () => {
    const said = "값은 [자료 2], @나루 [자료1] [없는 자료] [자료 3]";
    const over = { body: said, line: said, changed: said, objection: said };
    const j = {
      turns: [turn("p1", 1, over), turn("p1", 3, over)],
      asks: [{ person: "p1", status: "done" as const, parts: [{ to: ["p2"], text: said }] }],
      answers: [{ person: "p2", status: "done" as const, parts: [{ q: "p1-1", text: said }] }],
    };
    const refs = (html: string) =>
      [...html.matchAll(/<button type="button" class="discussion-ref">([^<]*)</g)].map((m) => m[1]);
    const html = render(upTo(12, { ...j, ...gathered(), status: "writing" }));
    expect(refs(html)).toEqual(Array(9).fill(["[자료 2]", "[자료1]"]).flat());
    expect(words(html).split(said)).toHaveLength(10);
    expect(html).toContain('<span class="discussion-at">@나루</span>');
    expect(refs(render(upTo(12, { ...j, status: "writing" })))).toEqual([]);
  });
  it("while it is gathered: that alone is going, what is read now for its owner; none found, ended there (#721 C15, C17)", () => {
    const going = {
      ...upTo(-1),
      ...gathered({ status: "running", after: null, items: [], found: 0 }),
    };
    const activity = { kind: "fetch" as const, label: "페이지 읽는 중 · 2번째 페이지", at: 1 };
    const mine = words(render({ ...going, activity }));
    expect(mine).toContain("자료 모으기 · ");
    expect(mine).toContain("페이지 읽는 중 · 2번째 페이지");
    expect(mine).toContain("중지");
    for (const over of [{}, { owned: false, open: undefined }]) {
      const html = render({ ...going, ...over });
      expect(words(html)).toContain("웹에서 자료를 찾고 있어요");
      expect(words(html)).not.toMatch(/쓰고 있어요|첫 의견 0|찾지 못한/);
      expect(html).not.toContain('data-stage="first"');
    }
    const failed = endedAt(going, {
      status: "failed",
      errorCode: "no_findings",
      ...gathered({ items: [], found: 0b100 }),
    });
    const html = render(failed);
    expect(words(html)).toContain("쓸 만한 자료를 찾지 못했어요.");
    expect(words(html)).not.toMatch(/첫 의견|쓰지 못했어요|달라진 점/);
  });
  it("shared with someone: what was gathered and where it is from, as its owner sees it (#721 C18)", () => {
    const theirs = render(upTo(1, { ...gathered(), owned: false, open: undefined }));
    expect(materials(theirs)).toEqual(materials(render(upTo(1, gathered()))));
    for (const s of ["2026-10-03 10:03 KST", "https://a.test/1"]) expect(words(theirs)).toContain(s);
    const plan = words(render(job({ ...waiting, ...gathered(), material: undefined, owned: false })));
    expect(plan).toContain("자료를 먼저 모을지는 승인할 때 정해요.선반의 값이웃집의 사례");
  });

  const waiting: Partial<DiscussionJob> = {
    status: "awaiting_approval",
    turns: [],
    approvedAt: null,
    endedAt: null,
  };
  it("the plan: who, what each cares about, the one who objects, the time, and what it does not promise (C2)", () => {
    const html = render(job(waiting));
    for (const p of PEOPLE) expect(html).toContain(`중요하게 보는 것: ${p.care}`);
    expect(html.match(/반대 맡음/g)).toHaveLength(1);
    expect(html).toContain("예상 5분 · 최대 15분");
    expect(html).toContain("자료 모으기 → 첫 의견 → 묻기 → 답하기 → 고쳐 쓰기 → 달라진 점 → 정리");
    expect(html).toContain(
      "세 사람이 저마다 의견을 쓰고, 서로 묻고 답한 뒤 고쳐 쓰고, 처음과 무엇이 달라졌는지 말해요. 더 나은 답 하나를 약속하지는 않아요. 주제에 적은 글과 모은 자료, 모델이 아는 것으로 써요. 모두가 같은 자료를 봐요. 승인하면 모델을 많아야 14번 불러요.",
    );
    expect(html).toContain("discussion-approve");
  });
  it.each<[string, (n: number) => { name: string; no?: number }]>([
    ["a name and its number", (no) => ({ name: "값", no })],
    ["names that end with one", (n) => ({ name: `값 ${n}` })],
  ])(
    "ten talk as fewer do: how many, each told apart, a question of several one (#721 C11, C13): %s",
    (_, of) => {
      const people = [
        ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({ id: `p${n}`, ...of(n), care: "값", against: false })),
        ...["나루", "다온"].map((name, i) => ({ id: `p${i + 8}`, name, care: name, against: false })),
        { id: "p10", name: "라온", care: "자리", against: true },
      ];
      const ten = job({
        plan: { title: "작은 부엌", mode: "analyze", people, estimateMinutes: 4 },
        turns: ([1, 3] as const).flatMap((r) => people.map((p) => turn(p.id, r, { changed: "옮겼다" }))),
        asks: people.map(({ id }) => ({
          person: id,
          status: "done",
          parts: [
            id === "p8"
              ? { to: people.slice(0, 7).map((p) => p.id), text: "@값: 모두에게" }
              : { to: [], text: id === "p9" ? "@값 2의 말" : "없어요" },
          ],
        })),
        answers: people.map(({ id }, i) => ({
          person: id,
          status: "done",
          parts: i < 7 ? [{ q: "p8-1", text: "답" }] : [],
        })),
      });
      expect(words(render(ten))).toContain("열 사람 · 질문 1개 · 답 7개");
      expect(words(render(ten))).toContain("달라진 점 · 열 모두 달라졌어요");
      const open = render({ ...ten, status: "writing" });
      for (let n = 1; n <= 7; n++) expect(open).toContain(`<strong>값 ${n}</strong>`);
      expect(open).toContain('<span class="discussion-at">@값</span>: 모두에게');
      expect(open).toContain('<span class="discussion-at">@값 2</span>의 말');
      // One letter for several: the number with it.
      const faces = [...open.matchAll(/class="discussion-face" data-c="(\d+)"[^>]*>(.+?)</g)].slice(0, 10);
      expect(faces.map((m) => m[2])).toEqual([
        ...[1, 2, 3, 4, 5, 6, 7].map((n) => `값${n}`),
        "나",
        "다",
        "라",
      ]);
      expect(new Set(faces.map((m) => m[1])).size).toBe(10);
    },
  );
  /** What the card says of the files it was started with, a line each. */
  const filesIn = (over: Partial<DiscussionJob>) =>
    [
      ...(/<div[^>]*discussion-files">(.*?)<\/div>/s.exec(render(job(over)))?.[1] ?? "").matchAll(
        /<p>(.*?)<\/p>/g,
      ),
    ].map((m) => m[1]);
  it.each<[string, number[], string[], string[]?]>([
    ["all read", [2, 0, 0, 0, 0], ["붙인 파일 2개 · 모두가 같은 글을 봐요."]],
    [
      "too long, alone",
      [1, 1, 0, 0, 0],
      ["붙인 파일 1개 · 모두가 같은 글을 봐요.", "글이 길어 앞에서부터 2만 자까지만 봐요."],
    ],
    [
      "… the second of three",
      [3, 2, 0, 0, 0],
      [
        "붙인 파일 3개 · 모두가 같은 글을 봐요.",
        "글이 길어 앞에서부터 모두 합쳐 2만 자까지만 봐요. 2번째 파일은 끝까지 보지 못했고, 그 뒤의 파일은 보지 못했어요.",
      ],
    ],
    [
      "… the last of two",
      [2, 2, 0, 0, 0],
      [
        "붙인 파일 2개 · 모두가 같은 글을 봐요.",
        "글이 길어 앞에서부터 모두 합쳐 2만 자까지만 봐요. 2번째 파일은 끝까지 보지 못했어요.",
      ],
    ],
    [
      "one not read, one deleted",
      [3, 0, 0, 1, 1],
      [
        "붙인 파일 3개 · 모두가 같은 글을 봐요.",
        "1개는 읽지 못해서 빼고 이야기해요.",
        "1개는 도중에 지워져서 그다음 글부터 빠졌어요.",
      ],
      [
        "붙인 파일 3개 · 모두가 같은 글을 봐요.",
        "1개는 지금은 읽지 못했어요. 다음 글을 쓸 때 다시 읽어 봐요.",
        "1개는 도중에 지워져서 그다음 글부터 빠졌어요.",
      ],
    ],
    [
      "one not all taken out",
      [2, 0, 1, 0, 0],
      ["붙인 파일 2개 · 모두가 같은 글을 봐요.", "1개는 글을 끝까지 꺼내지 못해서 꺼낸 데까지만 봐요."],
    ],
    [
      "none of them read",
      [2, 0, 0, 2, 0],
      ["붙인 파일 2개를 읽지 못해서 파일 없이 이야기해요."],
      ["붙인 파일 2개를 지금은 읽지 못했어요. 다음 글을 쓸 때 다시 읽어 봐요."],
    ],
  ])(
    "the files it was started with, %s: how many, never which — to who it is shared with too (#721 C19, C20)",
    (_, n, said, before = said) => {
      const files = { count: n[0]!, cut: n[1]!, part: n[2]!, unread: n[3]!, gone: n[4]! };
      const waits = { status: "awaiting_approval", approvedAt: null } as const;
      // One not read by then is read again for what is written next: that is said as long as there is such a thing.
      expect(filesIn({ ...waits, files })).toEqual(before);
      expect(filesIn({ ...waits, status: "cancelled", files })).toEqual(said);
      for (const over of [{}, { owned: false, open: undefined }])
        expect(filesIn({ ...over, files })).toEqual(said);
      expect(filesIn({})).toEqual([]);
    },
  );

  it("two who are several, one of them told by the place by now: no number put after it, a question of either one (#721 C12, C13)", () => {
    const people = [1, 2, 3, 4, 5].map((n) => ({
      id: `p${n}`,
      ...(n < 3 ? { name: `참여자 ${n}` } : n < 5 ? { name: "나루", no: n - 2 } : { name: "라온" }),
      care: "값",
      against: n === 5,
    }));
    const html = render(
      job({
        plan: { title: "작은 부엌", mode: "analyze", people, estimateMinutes: 2 },
        turns: ([1, 3] as const).flatMap((r) => people.map((p) => turn(p.id, r))),
        asks: people.map(({ id }) => ({
          person: id,
          status: "done",
          parts: [{ to: { p4: ["p1", "p2"], p5: ["p3", "p4"] }[id] ?? [], text: "글" }],
        })),
        answers: people.map(({ id }) => ({ person: id, status: "done", parts: [] })),
      }),
    );
    expect(words(html)).toContain("다섯 사람 · 질문 2개");
    const shown = [...html.matchAll(/class="discussion-face"[^>]*>(.*?)<.*?<strong>(.*?)<\/strong>/gs)];
    expect(shown.slice(0, 5).map((m) => [m[1], m[2]])).toEqual([
      ["참1", "참여자 1"],
      ["참2", "참여자 2"],
      ["나1", "나루 1"],
      ["나2", "나루 2"],
      ["라", "라온"],
    ]);
  });
  it("the number on a face is one's place among several, whatever the name ends with (#721 C12)", () => {
    const facesOf = (...names: string[]) => {
      const people = names.map((name, i) => ({ id: `p${i + 1}`, name, care: "값", against: i === 2 }));
      const html = render(
        job({
          status: "writing",
          plan: { title: "작은 부엌", mode: "analyze", people, estimateMinutes: 2 },
          turns: ([1, 3] as const).flatMap((r) => people.map((p) => turn(p.id, r))),
          asks: null,
          answers: null,
        }),
      );
      return [...html.matchAll(/class="discussion-face"[^>]*>(.*?)</g)].slice(0, 3).map((m) => m[1]);
    };
    expect(facesOf("값 1", "값 2", "나루")).toEqual(["값1", "값2", "나"]);
    expect(facesOf("값 90210334", "값 77120945", "값 1")).toEqual(["값1", "값2", "값3"]);
    expect(facesOf("값 90210334", "나루 77120945", "다온")).toEqual(["값", "나", "다"]);
    expect(facesOf("값 007", "값 2027", "다온 3")).toEqual(["값1", "값2", "다"]);
  });
  const asking: Partial<DiscussionJob> = {
    ...waiting,
    status: "clarifying",
    plan: null,
    clarify: { question: "몇 명?", answer: null },
  };
  it("turned off while it waits: what it holds, why, and 취소 alone (C21)", () => {
    for (const w of [waiting, asking]) {
      const html = render(job({ ...w, open: false }));
      expect(html).toContain(DISCUSSION_OFF_TEXT);
      expect(html).toContain("discussion-cancel");
      expect(html).not.toMatch(/discussion-(approve|edit)|답하기<|<input/);
    }
    expect(render(job({ ...waiting, open: false }))).toContain("중요하게 보는 것: 값");
    expect(render(job({ ...asking, open: false }))).toContain("몇 명?");
  });
  it("shared with someone: read, no button, nothing of being off (C17)", () => {
    for (const w of [waiting, asking, { status: "researching" } as const, {}]) {
      const html = render(job({ ...w, owned: false, open: undefined }));
      expect(html).not.toMatch(BUTTONS);
      expect(html).not.toContain(DISCUSSION_OFF_TEXT);
    }
  });
  it("ended while it was answered: what was cut off and what was not begun alike are not written (#721 C4)", () => {
    const html = render(endedAt(upTo(6)));
    expect(html).toContain("답 0개");
    const open = words(render({ ...endedAt(upTo(6)), status: "writing" }));
    expect(open.match(/답을 쓰지 못했어요/g)).toHaveLength(3);
    expect(open).not.toContain("따로 답하지 않았어요");
  });
  it("a name is marked as it is told apart — however it is put together — and stands as it was written (#721 C2, C8)", () => {
    const names = ["각 진", "가", "가 나", "a.b"];
    const plan = {
      ...job().plan!,
      people: names.map((name, i) => ({ ...PEOPLE[i % 3]!, id: `p${i + 1}`, name })),
    };
    const marked = (text: string) => {
      const asks: DiscussionAsk[] = [{ person: "p1", status: "done", parts: [{ to: ["p2"], text }] }];
      const answers: DiscussionAnswer[] = [
        { person: "p2", status: "done", parts: [{ q: "p1-1", text: "답" }] },
      ];
      const turns = [turn("p1", 1), turn("p2", 1)];
      const html = render(upTo(12, { status: "writing", plan, turns, asks, answers }));
      const [, ask, answer] = html.split(/data-stage="(?:ask|answer)"/);
      const marks = (s: string) =>
        [...s.matchAll(/<span class="discussion-at">([^<]*)<\/span>/g)].map((m) => m[1]!);
      // In the question, and where it stands over its answer; not a letter of it changed.
      expect(marks(answer!), text).toEqual(marks(ask!));
      for (const s of [ask!, answer!]) expect(words(s)).toContain(text);
      return marks(ask!);
    };
    const nfd = "@각 진".normalize("NFD");
    expect(nfd).not.toBe("@각 진");
    expect(marked(`${nfd}: 왜요?`)).toEqual([nfd]);
    expect(marked("@각  진에게: 왜요?")).toEqual(["@각  진"]);
    expect(marked("@각\u200b 진: 왜요?")).toEqual(["@각\u200b 진"]);
    // The longest of them; no part of a letter.
    expect(marked("@가 나, @가: 왜요? @가")).toEqual(["@가 나", "@가", "@가"]);
    expect(marked("@각: 왜요?".normalize("NFD"))).toEqual([]);
    expect(marked("@a.b: 왜요? @axb @모르는 사람")).toEqual(["@a.b"]);
  });
  it("wherever someone's words stand their names are marked, and not a letter of them is changed (#721 C8, C10)", () => {
    // (A name of a discussion from before #721 may hold an `@`, and one of them be the end of another.)
    const names = ["가@나", "나", "다"];
    const plan = {
      ...job().plan!,
      people: names.map((name, i) => ({ ...PEOPLE[i]!, id: `p${i + 1}`, name })),
    };
    const said = (where: string) => `${where} @가@나, @나: @다@나 @없는 이`;
    const mark = (s: string) => `<span class="discussion-at">${s}</span>`;
    const shown = (where: string) =>
      `<div class="md plain">${where} ${mark("@가@나")}, ${mark("@나")}: ${mark("@다")}${mark("@나")} @없는 이</div>`;
    const of = (round: 1 | 2 | 3, over: Partial<DiscussionTurn> = {}) =>
      turn("p1", round, { body: said(`본문${round}`), line: said(`한줄${round}`), ...over });
    const last = of(3, { changed: said("달라짐"), objection: said("반대") });
    const now = render(
      upTo(12, {
        status: "writing",
        plan,
        turns: [of(1), last],
        asks: [{ person: "p1", status: "done", parts: [{ to: ["p2"], text: said("질문") }] }],
        answers: [{ person: "p2", status: "done", parts: [{ q: "p1-1", text: said("답") }] }],
      }),
    );
    const before = render({
      ...upTo(12, { status: "writing", plan, turns: [of(1), of(2), last] }),
      asks: null,
      answers: null,
    });
    for (const [html, places] of [
      [now, { 본문1: 1, 한줄1: 1, 본문3: 1, 한줄3: 1, 달라짐: 1, 반대: 1, 질문: 2, 답: 1 }],
      [before, { 본문1: 1, 한줄1: 1, 본문2: 1, 한줄2: 1, 본문3: 1, 한줄3: 1, 달라짐: 1, 반대: 1 }],
    ] as const)
      for (const [where, times] of Object.entries(places)) {
        expect(html.split(shown(where)).length - 1, where).toBe(times);
        expect(words(html).split(said(where)).length - 1, where).toBe(times);
      }
  });
  it("texts are words, never markup", () => {
    const bad = "<img src=x onerror=1> **값** @나루<b>";
    const html = render(
      upTo(12, {
        status: "writing",
        turns: [
          turn("p1", 1, { line: bad, body: bad }),
          turn("p1", 3, { line: bad, body: bad, changed: bad, objection: bad }),
        ],
        asks: [{ person: "p1", status: "done", parts: [{ to: ["p2"], text: bad }] }],
        answers: [{ person: "p2", status: "done", parts: [{ q: "p1-1", text: bad }] }],
      }),
    );
    expect(html).not.toMatch(/<img|<b>/);
    expect(
      html.match(
        /&lt;img src=x onerror=1&gt; \*\*값\*\* (<span class="discussion-at">)?@나루(<\/span>)?&lt;b&gt;/g,
      ),
    ).toHaveLength(9);
  });
});

/** The card on a page that lives: pressed, typed into, told of newer states, left and come back to. */
describe("the card as it is used", () => {
  type Node = FakeElement & { kids: Node[]; nodeValue?: string };
  let page: ReturnType<typeof stage> | undefined;
  afterEach(() => {
    page?.unmount();
    page = undefined;
    vi.restoreAllMocks();
  });
  /** `away`: what is there while the card is left. */
  async function show(
    card: ReactNode = createElement(DiscussionCard, { jobId: "j1" }),
    { away = null, strict = false }: { away?: ReactNode; strict?: boolean } = {},
  ) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: 1, retryDelay: 1, staleTime: 5000 } } });
    let here = true;
    page = stage(() => createElement(QueryClientProvider, { client: qc }, here ? card : away), strict);
    const doc = page.win.document as unknown as { createTextNode: (s: string) => unknown };
    doc.createTextNode = (s: string) =>
      Object.assign(new FakeElement("span", page!.win.document as never), { nodeType: 3, nodeValue: s });
    const tick = async () => {
      for (let i = 0; i < 4; i++) {
        await page!.caughtUp();
        await new Promise((r) => setTimeout(r, 2));
      }
    };
    const all = (n: Node): Node[] => [n, ...n.kids.flatMap(all)];
    const nodes = (of: Node = page!.box as unknown as Node) => all(of);
    const text = (of?: Node) =>
      nodes(of)
        .map((n) => n.nodeValue ?? n.textContent)
        .join("");
    type Props = {
      value: string;
      disabled?: boolean;
      onChange: (e: object) => void;
      onClick: (e?: object) => void;
      onSubmit: (e: object) => void;
    };
    const props = (n: Node | undefined) =>
      (n as unknown as Record<string, Props>)[Object.keys(n!).find((k) => k.startsWith("__reactProps"))!]!;
    const buttons = () => nodes().filter((n) => n.nodeName === "BUTTON");
    await tick();
    return {
      text,
      tick,
      buttons: () => buttons().map((b) => b.attrs.get("aria-label") ?? text(b)),
      /** … the ones that cannot be pressed. */
      disabled: () =>
        buttons()
          .filter((b) => props(b).disabled)
          .map((b) => b.attrs.get("aria-label") ?? text(b)),
      inputs: () =>
        nodes()
          .filter((n) => n.nodeName === "INPUT")
          .map((n) => props(n).value),
      /** What is looked for on the web, as it stands in its box; typed over. */
      sought: () =>
        nodes()
          .filter((n) => n.nodeName === "TEXTAREA")
          .map((n) => props(n).value),
      seek: async (value: string) => {
        props(nodes().find((n) => n.nodeName === "TEXTAREA")).onChange({ target: { value } });
        await tick();
      },
      type: async (i: number, value: string) => {
        props(nodes().filter((n) => n.nodeName === "INPUT")[i]).onChange({ target: { value } });
        await tick();
      },
      press: async (name: string) => {
        props(buttons().find((b) => (b.attrs.get("aria-label") ?? text(b)) === name)).onClick();
        await tick();
      },
      submit: async () => {
        props(nodes().find((n) => n.nodeName === "FORM")).onSubmit({ preventDefault: () => {} });
        await tick();
      },
      /** The stages there are, in order, and every line of text under them. */
      stages: () => nodes().flatMap((n) => n.attrs.get("data-stage") ?? []),
      /** Which texts are open: an opinion as `person-round`, a question or an answer as its words. */
      open: () =>
        [...text().matchAll(/(p\d-\d) 본문|(?<=: )(..의 (?:두 번째 )?질문)|(..의 답)/g)].map(
          (m) => m[1] ?? m[2] ?? m[3],
        ),
      /** The live stream brings `j`. */
      told: async (j: DiscussionJob) => {
        qc.setQueryData(["research", j.id], j);
        await tick();
      },
      /** Everything shown is read again. */
      reread: async () => {
        void qc.invalidateQueries();
        await tick();
      },
      /** Another screen, or back to this one. */
      go: async (to: boolean) => {
        here = to;
        await tick();
      },
    };
  }
  it("a stage folded while it goes on: what is there is, what comes later is open, and the end changes neither (#721 C9)", async () => {
    vi.spyOn(discussion, "get").mockResolvedValue(upTo(2));
    const t = await show();
    expect(t.open()).toEqual(["p1-1", "p2-1"]);
    await t.press("첫 의견접기");
    expect(t.open()).toEqual([]);
    expect(t.buttons()).toContain("첫 의견 2개펼치기");
    await t.told(upTo(5));
    expect(t.open()).toEqual(["p3-1", "가람의 질문", "나루의 질문", "나루의 두 번째 질문"]);
    await t.press("모두 펼치기");
    await t.press("모두 접기");
    expect(t.open()).toEqual([]);
    expect(t.buttons()).toContain("첫 의견 3개펼치기");
    expect(t.buttons()).toContain("질문 3개펼치기");
    await t.told(upTo(7));
    // (An answer comes with its question.)
    expect(t.open()).toEqual(["나루의 질문", "가람의 답"]);
    await t.press("질문 3개펼치기");
    expect(t.open()).toEqual([
      "가람의 질문",
      "나루의 질문",
      "나루의 두 번째 질문",
      "나루의 질문",
      "가람의 답",
    ]);
    await t.press("묻기접기");
    await t.told(job({ version: 20 }));
    expect(t.open()).toEqual([
      ...["나루의 질문", "가람의 답", "가람의 질문", "나루의 답", "나루의 두 번째 질문", "다온의 답"],
      ...["p1-3", "p2-3", "p3-3"],
    ]);
    expect(t.buttons()).toContain("달라진 점접기");
    await t.press("모두 펼치기");
    expect(t.open()).toHaveLength(15);
    await t.press("모두 접기");
    expect(t.open()).toEqual([]);
    expect(t.text()).not.toContain("처음");
  });

  it("ended wherever it was: the stages and the texts that were there stand as they stood, and what changed comes last (#721 C8)", async () => {
    // (Nobody asks: nobody is to answer, and it goes on.)
    const nobody = {
      asks: ASKS.map((a) => ({ ...a, parts: [{ to: [], text: "묻지 않는다" }] })),
      answers: ANSWERS.map((a) => ({ ...a, parts: [] })),
    };
    /** Between two stages: nothing of the next is begun. */
    const between = (j: DiscussionJob) => ({
      ...j,
      turns: j.turns.map((t) => (t.status === "running" ? { ...t, status: "waiting" as const } : t)),
      asks: j.asks!.map((t) => (t.status === "running" ? { ...t, status: "waiting" as const } : t)),
      answers: j.answers!.map((t) => (t.status === "running" ? { ...t, status: "waiting" as const } : t)),
    });
    const out = (j: DiscussionJob): DiscussionJob => {
      const gone = <T extends { person: string }>(t: T) =>
        t.person === "p3" ? { ...t, status: "missing" as const, body: "", line: "", parts: [] } : t;
      return { ...j, turns: j.turns.map(gone), asks: j.asks!.map(gone), answers: j.answers!.map(gone) };
    };
    const ALL = ["first", "ask", "answer", "revise"];
    const cases: [string, DiscussionJob, string[]][] = [
      ...Array.from({ length: 12 }, (_, n): [string, DiscussionJob, string[]] => [
        `${n} over`,
        upTo(n),
        ALL.slice(0, Math.floor(n / 3) + 1),
      ]),
      ["nobody asked, the first revising", upTo(9, nobody), ALL],
      ["… one over", upTo(10, nobody), ALL],
      ...[0, 3, 6, 9].map((n): [string, DiscussionJob, string[]] => [
        `between, ${n} over`,
        between(upTo(n)),
        ALL.slice(0, Math.max(1, n / 3)),
      ]),
      ["one without a first opinion, asking", out(upTo(4)), ALL.slice(0, 2)],
      ["summing up", upTo(12, { status: "writing" }), [...ALL, "changed"]],
    ];
    for (const [name, going, stages] of cases) {
      vi.spyOn(discussion, "get").mockResolvedValue(going);
      const t = await show();
      expect(t.stages(), name).toEqual(stages);
      expect(t.text(), name).toContain("쓰고 있어요");
      const open = t.open();
      const nobodyAsked = t.text().includes("받은 질문이 없었어요");
      await t.told(endedAt(going));
      const any = going.turns.some((x) => x.round === 1 && x.status === "done");
      expect(t.stages(), name).toEqual(
        any ? [...ALL.slice(0, stages.filter((s) => s !== "changed").length), "changed"] : stages,
      );
      expect(t.open().slice(0, open.length), name).toEqual(open);
      expect(t.text().includes("받은 질문이 없었어요"), name).toBe(nobodyAsked);
      page!.unmount();
    }
  });
  it("one from before people asked each other: what was argued is read with its line (#721 C10)", async () => {
    vi.spyOn(discussion, "get").mockResolvedValue(old());
    const t = await show();
    await t.press("서로 따진 것 3개펼치기");
    for (const p of PEOPLE) expect(t.text()).toContain(`${p.id}-2 줄임${p.id}-2 본문`);
    await t.press("모두 펼치기");
    for (const r of [1, 3]) expect(t.text()).not.toContain(`p1-${r} 줄임p1-${r} 본문`);
  });

  const waiting: Partial<DiscussionJob> = {
    status: "awaiting_approval",
    turns: [],
    approvedAt: null,
    endedAt: null,
  };
  const ASKING = {
    status: "clarifying",
    plan: null,
    clarify: { question: "몇 명?", answer: null },
  } as const;
  it("how many each is: as many as ten in all, and what it will take said at once (#721 C11, C12)", async () => {
    vi.spyOn(discussion, "get").mockResolvedValue(job(waiting));
    const approve = vi.spyOn(discussion, "approve").mockReturnValue(new Promise(() => {}));
    const t = await show();
    expect(t.text()).toContain("함께 이야기할 사람 · 3명 (10명까지)");
    await t.press("고치기");
    // Three are the fewest there may be.
    expect(t.disabled()).toEqual(expect.arrayContaining(["1번째 사람 줄이기", "1번째 사람 빼기"]));
    for (let i = 0; i < 6; i++) await t.press("1번째 사람 늘리기");
    await t.press("3번째 사람 늘리기");
    for (const s of ["함께 이야기할 사람 · 10명 (10명까지)", "열 사람이", "많아야 42번", "예상 7분"])
      expect(t.text()).toContain(s);
    expect(t.disabled()).toEqual([
      "1번째 사람 늘리기",
      "2번째 사람 줄이기",
      "2번째 사람 늘리기",
      "3번째 사람 늘리기",
      "3번째 사람 빼기",
    ]);
    expect(t.buttons()).not.toContain("+ 사람 추가");
    await t.press("1번째 사람 줄이기");
    expect(t.text()).toContain("많아야 38번");
    expect(t.buttons()).toContain("+ 사람 추가");

    // A name that cannot be, with its number: why, and it is not approved.
    for (const [i, name, why] of [
      [2, "가람 3", '이름이 겹쳐요: "가람 3". 한쪽을 다른 이름으로 적어 주세요.'],
      [2, "가람 8", '이름이 겹쳐요: "가람 1", "가람 8". 한쪽을 다른 이름으로 적어 주세요.'],
      [2, "가람", '이름이 겹쳐요: "가람", "가람 1". 한쪽을 다른 이름으로 적어 주세요.'],
      [0, "", "1번째 사람: 이름은 20자까지 한 줄로 적어 주세요. @와 콜론(:)은 쓸 수 없어요."],
      [5, " ", "3번째 사람: 중요하게 보는 것은 200자까지 한 줄로 적어 주세요."],
      [0, "가".repeat(19), "뒤에 번호가 붙으니 이름을 18자까지로 줄여 주세요."],
    ] as const) {
      const was = t.inputs()[i]!;
      await t.type(i, name);
      expect(t.text()).toContain(why);
      expect(t.disabled()).toContain("고친 계획으로 승인");
      await t.type(i, was);
      expect(t.disabled()).not.toContain("고친 계획으로 승인");
    }
    await t.press("고친 계획으로 승인");
    expect(approve).toHaveBeenCalledWith("j1", {
      mode: "analyze",
      people: PEOPLE.map(({ name, care, against }, i) => ({ name, care, against, count: [6, 1, 2][i] })),
      gather: "",
    });
  });
  it("gathered first unless the reader says not to, and what is looked for as they write it (#721 C14)", async () => {
    const plan = { ...job().plan!, gather: GATHER };
    vi.spyOn(discussion, "get").mockResolvedValue(job({ ...waiting, plan }));
    const approve = vi.spyOn(discussion, "approve").mockReturnValue(new Promise(() => {}));
    const t = await show();
    expect(t.sought()).toEqual([GATHER]);
    expect(t.text()).toContain("모델을 한 번 더 부르고, 그 안에서 검색 도구를 최대 12번 써요.");
    for (const [lines, ok] of [
      [Array(5).fill("줄"), true],
      [Array(6).fill("줄"), false],
      [["가".repeat(200)], true],
      [["가".repeat(201)], false],
    ] as [string[], boolean][]) {
      await t.seek(lines.join("\n"));
      expect(t.text().includes("찾을 것은 5줄까지, 한 줄에 200자까지 적어 주세요.")).toBe(!ok);
      expect(t.disabled().includes("승인")).toBe(!ok);
    }
    // Sent as it was written, one text.
    await t.seek("  벽 선반의 값 \n\n조리대의 크기\n");
    await t.press("승인");
    expect(approve).toHaveBeenLastCalledWith("j1", { gather: "  벽 선반의 값 \n\n조리대의 크기\n" });
  });
  it("what is looked for emptied or blank is still gathered: sent as it is (#721 C14)", async () => {
    for (const text of ["", " \n"]) {
      const plan = { ...job().plan!, gather: GATHER };
      vi.spyOn(discussion, "get").mockResolvedValue(job({ ...waiting, plan }));
      const approve = vi.spyOn(discussion, "approve").mockReturnValue(new Promise(() => {}));
      const t = await show();
      await t.seek(text);
      await t.press("승인");
      expect(approve).toHaveBeenLastCalledWith("j1", { gather: text });
    }
  });
  it("주어진 것만으로: said and asked for as before there was any gathering (#721 C14)", async () => {
    const plan = { ...job().plan!, gather: GATHER };
    vi.spyOn(discussion, "get").mockResolvedValue(job({ ...waiting, plan }));
    const approve = vi.spyOn(discussion, "approve").mockResolvedValue(job({ ...waiting, plan }));
    const t = await show();
    await t.seek("줄\n".repeat(6));
    await t.press("주어진 것만으로");
    expect(t.sought()).toEqual([]);
    for (const s of [
      "예상 2분 · 최대 15분",
      "세 사람이 저마다 의견을 쓰고, 서로 묻고 답한 뒤 고쳐 쓰고, 처음과 무엇이 달라졌는지 말해요. 더 나은 답 하나를 약속하지는 않아요. 주제에 적은 글과 모델이 아는 것만으로 쓰고, 웹이나 파일은 찾지 않아요. 승인하면 모델을 많아야 13번 불러요.",
    ])
      expect(t.text()).toContain(s);
    expect(t.text()).toMatch(/(?<!→ )첫 의견 → 묻기 → 답하기 → 고쳐 쓰기 → 달라진 점 → 정리/);
    expect(t.text()).not.toMatch(/검색 도구|줄까지/);
    await t.press("승인");
    expect(approve).toHaveBeenLastCalledWith("j1", {});
    await t.press("고치기");
    await t.press("고친 계획으로 승인");
    expect(approve).toHaveBeenLastCalledWith("j1", {
      mode: "analyze",
      people: PEOPLE.map(({ name, care, against }) => ({ name, care, against, count: 1 })),
    });
    // What was written is there again.
    await t.press("자료를 먼저 모으기");
    expect(t.sought()).toEqual(["줄\n".repeat(6)]);
  });
  it("with files: what they write from, gathered first or not, and not read yet too; as without one when none is left (#721 C19)", async () => {
    const read = { count: 2, cut: 0, part: 0, unread: 2, gone: 0 };
    const files = vi.spyOn(discussion, "get").mockResolvedValue(job({ ...waiting, files: read }));
    const t = await show();
    expect(t.text()).toContain("주제에 적은 글과 붙인 파일, 모은 자료, 모델이 아는 것으로 써요.");
    await t.press("주어진 것만으로");
    expect(t.text()).toContain("주제에 적은 글과 붙인 파일, 모델이 아는 것만으로 쓰고, 웹은 찾지 않아요.");
    files.mockResolvedValue(job({ ...waiting, files: { ...read, unread: 0, gone: 2 } }));
    const none = await show();
    await none.press("주어진 것만으로");
    expect(none.text()).toContain("주제에 적은 글과 모델이 아는 것만으로 쓰고, 웹이나 파일은 찾지 않아요.");
  });
  it("known to be off: the plan being edited is shown, 취소 alone; known to be on again, edited on from there (C21)", async () => {
    const get = vi.spyOn(discussion, "get").mockResolvedValue(job(waiting));
    const t = await show();
    await t.press("고치기");
    await t.type(0, "고친 이름");
    await t.press("창작");
    await t.press("+ 사람 추가");
    const inputs = t.inputs();
    expect(inputs.slice(0, 2)).toEqual(["고친 이름", "값"]);
    expect(inputs).toHaveLength(8);
    // Pressed once more as it is off: the refusal, then the read after it.
    await t.type(6, "새 사람");
    await t.type(7, "빛");
    vi.spyOn(discussion, "approve").mockRejectedValue(new ApiError(409, "discussion_off"));
    get.mockResolvedValue(job({ ...waiting, open: false }));
    await t.press("고친 계획으로 승인");
    expect([t.inputs(), t.buttons()]).toEqual([[], ["취소"]]);
    for (const s of ["고친 이름", "새 사람", "중요하게 보는 것: 빛", "종류: 창작", DISCUSSION_OFF_TEXT])
      expect(t.text()).toContain(s);
    await t.told(job(waiting));
    expect(t.inputs()).toEqual([...inputs.slice(0, 6), "새 사람", "빛"]);
    expect(t.buttons()).toContain("되돌리기");
    expect(t.text()).not.toContain(DISCUSSION_OFF_TEXT);
  });
  it("… asked to write the people again (400), then off and on: still to be written (C2, C21)", async () => {
    vi.spyOn(discussion, "get").mockResolvedValue(job(waiting));
    vi.spyOn(discussion, "approve").mockRejectedValue(new ApiError(400, "invalid_request"));
    const t = await show();
    await t.press("승인");
    expect(t.inputs()).toHaveLength(6);
    await t.type(0, "");
    await t.told(job({ ...waiting, open: false }));
    expect([t.inputs(), t.buttons()]).toEqual([[], ["취소"]]);
    expect(t.text()).not.toContain("적어 주세요");
    await t.told(job(waiting));
    expect(t.inputs().slice(0, 2)).toEqual(["", "값"]);
  });
  it("… an answer being typed: shown, not to be changed, then gone on with (C21)", async () => {
    const asking = { ...waiting, ...ASKING };
    const get = vi.spyOn(discussion, "get").mockResolvedValue(job(asking));
    vi.spyOn(discussion, "clarify").mockRejectedValue(new ApiError(409, "discussion_off"));
    const t = await show();
    await t.type(0, "네 사람");
    get.mockResolvedValue(job({ ...asking, open: false }));
    await t.submit();
    expect([t.inputs(), t.buttons()]).toEqual([[], ["취소"]]);
    expect(t.text()).toContain("네 사람");
    await t.told(job(asking));
    expect(t.inputs()).toEqual(["네 사람"]);
    expect(t.text()).not.toContain(DISCUSSION_OFF_TEXT);
  });

  const RESEARCH = {
    ...job(),
    id: "j2",
    kind: "research",
    plan: {
      title: "조사 계획",
      subQuestions: ["가", "나"].map((question) => ({ id: question, question, scope: "web" })),
      estimateMinutes: 5,
      backend: "claude",
    },
    stage: "research",
    round: 0,
    sources: 0,
    elapsedMs: 0,
    files: 0,
    result: null,
  };
  /** Both cards; `said`: its job with one line to read. */
  const CARDS = [
    {
      name: "토론",
      its: "토론을",
      id: "j1",
      card: DiscussionCard,
      going: "토론하는 중이에요",
      said: (line: string, over: object = {}): object =>
        job({ turns: [turn("p1", 1, { line, body: line }), turn("p1", 3)], asks: [], answers: [], ...over }),
    },
    {
      name: "깊이 조사",
      its: "깊이 조사를",
      id: "j2",
      card: ResearchCard,
      going: "조사하는 중이에요",
      said: (line: string, over: object = {}): object => ({
        ...RESEARCH,
        questions: [
          {
            id: "q1",
            question: line,
            scope: "web",
            round: 0,
            status: "done",
            sources: 0,
            notes: 0,
            dropped: 0,
          },
        ],
        ...over,
      }),
    },
  ];
  const [, { said: researched }] = CARDS as [unknown, (typeof CARDS)[number]];

  it("두 카드는 대화로 돌아올 때마다 서버를 다시 읽는다", async () => {
    const get = vi.spyOn(discussion, "get").mockResolvedValue(job());
    const other = vi.spyOn(research, "get").mockResolvedValue(researched("처음 읽은 질문") as ResearchJob);
    const t = await show([
      createElement(DiscussionCard, { key: 1, jobId: "j1" }),
      createElement(ResearchCard, { key: 2, jobId: "j2" }),
    ]);
    await t.press("모두 펼치기");
    await t.go(false);
    get.mockResolvedValue(job({ turns: [turn("p1", 1, { line: "새로 읽은 줄" }), turn("p1", 3)] }));
    other.mockResolvedValue(researched("새로 읽은 질문") as ResearchJob);
    await t.go(true);
    expect([get.mock.calls.length, other.mock.calls.length]).toEqual([2, 2]);
    expect(t.text()).toContain("새로 읽은 줄");
    expect(t.text()).toContain("새로 읽은 질문");
    expect(t.open()).toEqual([]);
    await t.go(false);
    for (const read of [get, other]) read.mockRejectedValue(new ApiError(403, "forbidden"));
    await t.go(true);
    for (const { its } of CARDS) expect(t.text()).toContain(`${its} 불러오지 못했어요.`);
    expect(t.text()).not.toContain("새로 읽은");
  });
  describe.each(CARDS)("$name 카드는 대화로 돌아올 때마다 서버를 다시 읽는다: 요청", (kind) => {
    const { its, id, said } = kind;
    const card = (key = "a") => createElement(kind.card, { key, jobId: id });
    /** Every request the cards send, answered by hand. */
    function requests() {
      const sent: {
        id: string;
        signal: AbortSignal | null | undefined;
        answer: (body: object, status?: number) => void;
      }[] = [];
      vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
        return new Promise<Response>((resolve) =>
          sent.push({
            id: url.split("/").pop()!,
            signal: init.signal,
            answer: (body, status = 200) => resolve(Response.json(body, { status })),
          }),
        );
      });
      onTestFinished(() => void vi.unstubAllGlobals());
      return sent;
    }

    it("돌아온 뒤에 보낸 것의 답을 쓴다", async () => {
      const sent = requests();
      const t = await show(card());
      sent[0]!.answer(said("처음 읽은 줄"));
      await t.tick();
      await t.go(false);
      await t.go(true);
      await t.go(false);
      expect([sent.length, sent[1]!.signal?.aborted]).toEqual([2, true]);
      await t.go(true);
      expect(sent).toHaveLength(3);
      expect(t.text()).toContain("처음 읽은 줄");
      expect(t.text()).not.toMatch(/못했어요/);
      sent[1]!.answer(said("늦게 온 줄"));
      await t.tick();
      expect(t.text()).not.toContain("늦게 온 줄");
      sent[2]!.answer(said("새로 읽은 줄"));
      await t.tick();
      expect(t.text()).toContain("새로 읽은 줄");
      expect(sent).toHaveLength(3);
    });
    it.each([
      [403, "forbidden", "권한이 없어요."],
      [404, "not_found", "찾을 수 없어요."],
    ])("… 거절(%i)이면 카드의 글이 보이지 않고 까닭이 보인다", async (status, error, why) => {
      const sent = requests();
      const t = await show(card());
      sent[0]!.answer(said("처음 읽은 줄"));
      await t.tick();
      await t.go(false);
      await t.go(true);
      await t.go(false);
      await t.go(true);
      sent[2]!.answer({ error }, status);
      await t.tick();
      sent[1]!.answer(said("늦게 온 줄"));
      await t.tick();
      expect(t.text()).toBe(`${its} 불러오지 못했어요. ${why}`);
      expect(sent).toHaveLength(3);
    });
    it("… 처음 읽기에서도", async () => {
      const sent = requests();
      const t = await show(card());
      await t.go(false);
      await t.go(true);
      expect(sent.map((s) => s.signal?.aborted)).toEqual([true, false]);
      expect(t.text()).toBe(`${its} 불러오는 중…`);
      sent[1]!.answer(said("새로 읽은 줄"));
      await t.tick();
      expect(t.text()).toContain("새로 읽은 줄");
    });
    it("같은 것의 카드 둘 가운데 하나만 떠나면 남은 카드의 읽기는 이어진다", async () => {
      const sent = requests();
      const t = await show([card("a"), card("b")], { away: [card("a")] });
      await t.go(false);
      expect(sent.map((s) => s.signal?.aborted)).toEqual([false]);
      sent[0]!.answer(said("처음 읽은 줄"));
      await t.tick();
      expect(t.text()).toContain("처음 읽은 줄");
    });
    it("StrictMode: 오류 없이 읽힌다", async () => {
      const sent = requests();
      const t = await show(card(), { strict: true });
      expect(sent.map((s) => s.signal?.aborted)).toEqual([true, false]);
      expect(t.text()).toBe(`${its} 불러오는 중…`);
      sent[1]!.answer(said("새로 읽은 줄"));
      await t.tick();
      expect(t.text()).toContain("새로 읽은 줄");
    });

    const going = (line: string, version = 3) =>
      said(line, { status: "researching", endedAt: null, version });
    describe("누른 일의 답과 실시간으로 온 내용은 이미 읽어 둔 카드에만 쓴다", () => {
      it("누른 일의 답", async () => {
        const sent = requests();
        const t = await show(card());
        sent[0]!.answer(going("처음 읽은 줄"));
        await t.tick();
        await t.press("■ 중지");
        await t.go(false);
        await t.go(true);
        expect(sent.map((s) => s.id)).toEqual([id, "stop", id]);
        sent[2]!.answer({ error: "forbidden" }, 403);
        await t.tick();
        const closed = `${its} 불러오지 못했어요. 권한이 없어요.`;
        expect(t.text()).toBe(closed);
        sent[1]!.answer(said("누른 일의 줄", { status: "stopped", version: 9 }));
        await t.tick();
        expect(t.text()).toBe(closed);
        expect(sent).toHaveLength(3);
        await t.reread();
        sent[3]!.answer(said("새로 읽은 줄", { version: 9 }));
        await t.tick();
        expect(t.text()).toContain("새로 읽은 줄");
      });
      it("실시간으로 온 내용: 읽어 둔 카드에는 바로 쓴다", async () => {
        const streams: Stream[] = [];
        class Stream {
          closed = false;
          heard: ((e: { data: string }) => void)[] = [];
          constructor() {
            streams.push(this);
          }
          addEventListener(type: string, fn: (e: { data: string }) => void) {
            if (type === "job") this.heard.push(fn);
          }
          close() {
            this.closed = true;
          }
        }
        const sent = requests();
        vi.stubGlobal("EventSource", Stream);
        const t = await show(card());
        /** A connection brings `j` — a closed one too, late. */
        const told = async (by: Stream, j: object) => {
          expect(by.heard).toHaveLength(1);
          by.heard[0]!({ data: JSON.stringify(j) });
          await t.tick();
        };
        expect(streams).toHaveLength(0);
        sent[0]!.answer(going("처음 읽은 줄"));
        await t.tick();
        expect(streams.map((s) => s.closed)).toEqual([false]);
        await told(streams[0]!, going("실시간으로 온 줄", 4));
        expect(t.text()).toContain("실시간으로 온 줄");
        await t.reread();
        sent[1]!.answer({ error: "forbidden" }, 403);
        await t.tick();
        const closed = `${its} 불러오지 못했어요. 권한이 없어요.`;
        expect(t.text()).toBe(closed);
        expect(streams.map((s) => s.closed)).toEqual([true]);
        await told(streams[0]!, going("실시간으로 온 줄", 9));
        expect(t.text()).toBe(closed);
        await t.reread();
        sent[2]!.answer(going("새로 읽은 줄", 9));
        await t.tick();
        expect(t.text()).toContain("새로 읽은 줄");
        // Followed again, on a new connection: what that one alone brings shows at once.
        expect(streams.map((s) => s.closed)).toEqual([true, false]);
        await told(streams[1]!, going("실시간으로 온 줄", 10));
        expect(t.text()).toContain("실시간으로 온 줄");
      });
      it.each([
        ["승인", "awaiting_approval", "approve", "researching", kind.going],
        ["답하기", "clarifying", "clarify", "planning", "계획을 세우는 중이에요"],
        ["취소", "awaiting_approval", "cancel", "cancelled", "취소했어요"],
        ["■ 중지", "researching", "stop", "stopped", "중지했어요"],
      ])("읽어 둔 카드에는 바로 쓴다: %s", async (name, from, action, to, now) => {
        const sent = requests();
        const t = await show(card());
        sent[0]!.answer(said("줄", { status: from, clarify: ASKING.clarify, endedAt: null }));
        await t.tick();
        if (name === "답하기") {
          await t.type(0, "네 사람");
          await t.submit();
        } else await t.press(name);
        expect(sent.map((s) => s.id)).toEqual([id, action]);
        expect(t.text()).not.toContain(now);
        sent[1]!.answer(said("줄", { status: to, version: 9 }));
        await t.tick();
        expect(t.text()).toContain(now);
        expect(sent).toHaveLength(2);
      });
    });
    it("실시간 연결이 아예 없으면 도는 동안 3초마다 다시 읽고, 끝나면 멈춘다", async () => {
      // (Node is a server to the query library: it would set no timer. It has no `EventSource` either.)
      environmentManager.setIsServer(() => false);
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      onTestFinished(() => {
        vi.useRealTimers();
        environmentManager.setIsServer(() => true);
      });
      expect(typeof EventSource).toBe("undefined");
      const sent = requests();
      const t = await show(card());
      const after = async (ms: number) => {
        vi.advanceTimersByTime(ms);
        await t.tick();
        return sent.length;
      };
      sent[0]!.answer(going("처음 읽은 줄"));
      await t.tick();
      expect([await after(2999), await after(1)]).toEqual([1, 2]);
      sent[1]!.answer(going("두 번째 줄", 4));
      await t.tick();
      expect(t.text()).toContain("두 번째 줄");
      expect([await after(2999), await after(1)]).toEqual([2, 3]);
      sent[2]!.answer(said("끝난 줄", { version: 5 }));
      await t.tick();
      expect(t.text()).toContain("끝난 줄");
      expect(await after(30_000)).toBe(3);
    });
  });
});
