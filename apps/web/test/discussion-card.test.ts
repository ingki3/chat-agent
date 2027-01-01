import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  DISCUSSION_FAILURE_TEXT,
  ResearchErrorCode,
  type DiscussionJob,
  type DiscussionTurn,
  type RuntimeOption,
} from "@agentlee/shared";
import { ApiError, DISCUSSION_OFF_TEXT } from "../src/api.js";
import { DiscussionCard } from "../src/chat/DiscussionCard.js";
import {
  askErrorText,
  discussionOff,
  FILES_TEXT,
  LONG_TEXT,
  NOT_CLAUDE_TEXT,
  topicOff,
  UNKNOWN_TEXT,
} from "../src/chat/discussion.js";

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
const job = (over: Partial<DiscussionJob> = {}): DiscussionJob => ({
  kind: "discussion",
  id: "j1",
  conversationId: "c1",
  messageId: "m1",
  status: "done",
  question: "주제",
  clarify: null,
  plan: { title: "작은 부엌", mode: "analyze", people: PEOPLE, estimateMinutes: 4 },
  turns: ([1, 2, 3] as const).flatMap((r) => PEOPLE.map((p) => turn(p.id, r))),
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
const render = (j: DiscussionJob) => {
  const client = new QueryClient();
  client.setQueryData(["research", j.id], j);
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(DiscussionCard, { jobId: j.id })),
  );
};
const BUTTONS = /discussion-(approve|edit|cancel|stop)|답하기<|aria-label="종류"/;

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
  it("its topic: no file, 2,000 characters at most", () => {
    expect(topicOff("가".repeat(2000) + " ", false)).toBeNull();
    expect(topicOff("가".repeat(2001), false)).toBe(LONG_TEXT);
    expect(topicOff("글", true)).toBe(FILES_TEXT);
  });
  it("a refusal says 토론 of a 토론, and 깊이 조사's own words of a 깊이 조사", () => {
    const e = (code: string) => new ApiError(409, code);
    expect(askErrorText("discussion", e("discussion_off"))).toBe(DISCUSSION_OFF_TEXT);
    expect(askErrorText("discussion", e("research_busy"))).toContain("진행 중인 토론이나 깊이 조사가");
    expect(askErrorText("research", e("research_busy"))).toBe(
      "진행 중인 깊이 조사가 있어요. 끝나거나 멈춘 뒤에 시작하세요.",
    );
    expect(askErrorText("discussion", e("not_found"))).toBe("찾을 수 없어요.");
  });
});

describe("the card", () => {
  it("first seen over: ①② in one line, ③ what changed and what stays, each to be opened (C13)", () => {
    const html = render(
      job({
        turns: [
          ...job().turns.slice(0, 6),
          turn("p1", 3, { changed: "값을 낮췄다", objection: "그래도 비싸다" }),
        ],
      }),
    );
    expect(html).toContain("p1-1 줄임");
    expect(html).toContain("p2-2 줄임");
    expect(html).not.toContain("본문");
    expect(html).toContain("값을 낮췄다");
    expect(html).toContain("그래도 비싸다");
    expect(html).toContain("세 사람 · 글 7개 · 2분 05초");
    expect(html).toContain("모두 펼치기");
    expect(html).not.toContain("토론 기록 문서를 만들지 못했어요");
  });
  it("what was not written is said so, never left out (C10)", () => {
    const html = render(job());
    expect(html.match(/적지 않았어요/g)).toHaveLength(6);
  });
  it("still going: each text whole, who is writing and who waits, 중지 (C12)", () => {
    const html = render(
      job({
        status: "researching",
        endedAt: null,
        turns: [
          ...job().turns.slice(0, 3),
          turn("p1", 2),
          turn("p2", 2, { status: "running" }),
          turn("p3", 2, { status: "waiting" }),
          ...PEOPLE.map((p) => turn(p.id, 3, { status: "waiting" })),
        ],
      }),
    );
    expect(html).toContain("p1-1 본문");
    expect(html).toContain("p1-2 본문");
    expect(html).toContain("쓰는 중…");
    expect(html).toContain("차례를 기다리는 중");
    expect(html).toContain("② 서로 따져 보기 (1/3)");
    expect(html).not.toContain("③ 고쳐 쓰기 (");
    expect(html).toContain("discussion-stop");
  });
  it("without a first thought: by name, and out of the later rounds (C15)", () => {
    const html = render(
      job({ turns: job().turns.map((t) => (t.person === "p2" ? { ...t, status: "missing" as const } : t)) }),
    );
    expect(html.match(/<strong>나루<\/strong>/g)).toHaveLength(3);
    expect(html.match(/첫 생각을 쓰지 못해 빠졌어요/g)).toHaveLength(2);
    expect(html.match(/>쓰지 못했어요</g)).toHaveLength(1);
  });
  it.each(["stopped", "failed"] as const)("%s: why, and what was written stays (C17)", (status) => {
    const turns = job().turns.map((t, i) => (i < 2 ? t : { ...t, status: "missing" as const }));
    const html = render(job({ status, errorCode: status === "failed" ? "no_findings" : null, turns }));
    expect(html).toContain(`${DISCUSSION_FAILURE_TEXT[status === "failed" ? "no_findings" : "stopped"]}.`);
    expect(html).toContain("p1-1 줄임");
    expect(html).not.toContain("② 서로 따져 보기 (");
    expect(html).not.toMatch(BUTTONS);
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
    expect(html).toContain("예상 4분 · 최대 15분");
    expect(html).toContain(
      "세 사람이 따로 쓰고, 서로 따지고, 고쳐 쓰는 과정을 보여 드려요. 더 나은 답 하나를 약속하지는 않아요. 주제에 적은 글과 모델이 아는 것만으로 쓰고, 웹이나 파일은 찾지 않아요.",
    );
    expect(html).toContain("discussion-approve");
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
  it("texts are words, never markup", () => {
    const html = render(job({ turns: [turn("p1", 1, { line: "<img src=x onerror=1> **값**" })] }));
    expect(html).toContain("&lt;img src=x onerror=1&gt; **값**");
  });
});
