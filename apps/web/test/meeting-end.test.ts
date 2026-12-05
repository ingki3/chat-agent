import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MeetingView } from "@agentlee/shared";
import {
  followMinutes,
  MeetingPanel,
  meetingStatusText,
  minutesMoved,
  minutesState,
  retryMinutes,
  transcriptHead,
} from "../src/meeting/Meeting.js";

/**
 * 회의록 모드 stage ④ (#273): the bar and the transcript's header at the end of a meeting — each step shown while it
 * is held (review R12), the minutes run followed as any reply (its two queries), and 회의록 다시 만들기 (the failed
 * attempt sent, the stream opened again).
 */
vi.mock("../src/Sidebar.js", () => ({ CONVERSATIONS_KEY: ["conversations"] }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useSyncExternalStore: <T>(sub: (cb: () => void) => () => void, read: () => T, server?: () => T) =>
      actual.useSyncExternalStore(sub, read, server ?? read),
  };
});
afterEach(() => vi.restoreAllMocks());

const view = (o: Partial<MeetingView>): MeetingView => ({
  conversationId: "m",
  status: "finalizing",
  startedAt: 0,
  endedAt: 60_000,
  recordingEndedAt: 60_000,
  recordedSeconds: 60,
  lengthFinal: true,
  expectedLastSeq: 2,
  pieces: { received: 2, done: 2, failed: 0, missing: 0, pending: 0, waiting: 0 },
  transcribedUntilMs: 60_000,
  version: 9,
  errorCode: null,
  finalPass: null,
  minutes: { runId: null, artifactId: null, attempt: 0 },
  ...o,
});

function render(v: MeetingView) {
  const client = new QueryClient();
  client.setQueryData(["meeting", v.conversationId], v);
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(
        QueryClientProvider,
        { client },
        createElement(MeetingPanel, { conversationId: v.conversationId }),
      ),
    ),
  );
}
const status = (html: string) => html.match(/data-testid="meeting-status">([^<]+)/)?.[1];
const head = (html: string) => html.match(/data-testid="meeting-transcript-head">([^<]+)/)?.[1];

it("the bar names each step of the end: the speakers, waiting for a reply, writing, done, failed", () => {
  expect(meetingStatusText(view({}))).toBe("화자 정리 중");
  expect(meetingStatusText(view({ finalPass: "final" }))).toBe(
    "회의록 작성 대기(진행 중인 답변이 끝나면 시작)",
  );
  expect(
    meetingStatusText(view({ finalPass: "kept", minutes: { runId: "r", artifactId: null, attempt: 0 } })),
  ).toBe("회의록 작성 중");
  expect(meetingStatusText(view({ status: "done", finalPass: "final" }))).toBe("완료");
  expect(meetingStatusText(view({ status: "failed" }))).toBe("회의록 실패");
  expect(meetingStatusText(view({ status: "recording" }))).toBe("녹음 중");
  // Rendered while each step is held.
  expect(status(render(view({})))).toBe("화자 정리 중");
  expect(
    status(render(view({ finalPass: "final", minutes: { runId: "r1", artifactId: null, attempt: 0 } }))),
  ).toBe("회의록 작성 중");
});

it("the transcript's header: provisional while recording, final or kept once the meeting is over", () => {
  expect(transcriptHead(view({ status: "recording" }))).toBe(
    "받아쓰기 · 화자 번호는 임시예요(회의가 끝난 뒤 다시 정리해요).",
  );
  expect(transcriptHead(view({ finalPass: "final" }))).toBe(
    "받아쓰기 · 화자 구분을 마쳤어요(전체 녹음 기준). 이름은 회의록에서 추정해요.",
  );
  expect(transcriptHead(view({ status: "done", finalPass: "kept" }))).toBe(
    "받아쓰기 · 화자 번호는 임시예요(최종 정리를 하지 못했어요).",
  );
  expect(transcriptHead(view({ status: "stopped" }))).toBe("받아쓰기 · 화자 번호는 임시예요.");
  expect(head(render(view({ status: "done", finalPass: "final" })))).toContain("화자 구분을 마쳤어요");
});

it("done: 회의록 보기 opens the artifact's page; failed: the reason and 회의록 다시 만들기", () => {
  const done = render(
    view({ status: "done", finalPass: "final", minutes: { runId: "r1", artifactId: "art-1", attempt: 0 } }),
  );
  const link = /<a [^>]*data-testid="meeting-minutes-link"[^>]*>회의록 보기<\/a>/.exec(done)?.[0];
  expect(link).toContain('href="/a/art-1"');
  expect(done).not.toContain("meeting-retry");
  const failed = render(view({ status: "failed", errorCode: "meeting_minutes_missing", finalPass: "final" }));
  expect(failed).toContain("회의록 문서를 하나로 확인하지 못했어요. 받아쓴 내용은 남아 있어요.");
  expect(failed).toMatch(/data-testid="meeting-retry"[^>]*>회의록 다시 만들기</);
  expect(failed).not.toContain("meeting-minutes-link");
  // A restart's failure: said as the minutes', not as a stopped recording's.
  expect(render(view({ status: "failed", errorCode: "meeting_interrupted" }))).toContain(
    "정리하는 동안 서버가 다시 시작되어 회의록을 만들지 못했어요.",
  );
});

it("read again only when the end moves while the page follows — never for the first state seen (review r1)", () => {
  const waiting = minutesState(view({ finalPass: "final" }));
  const writing = minutesState(
    view({ finalPass: "final", minutes: { runId: "r1", artifactId: null, attempt: 0 } }),
  );
  const done = minutesState(view({ status: "done", minutes: { runId: "r1", artifactId: "a", attempt: 0 } }));
  // A page opened on a meeting already done (or writing): it has just read the conversation.
  expect([minutesMoved(null, done), minutesMoved(null, writing)]).toEqual([false, false]);
  expect(minutesMoved(waiting, writing)).toBe(true);
  expect(minutesMoved(writing, done)).toBe(true);
  expect(minutesMoved(done, done)).toBe(false);
  expect(minutesMoved(minutesState(view({ status: "recording" })), waiting)).toBe(false);
  expect(minutesMoved(writing, minutesState(view({ status: "failed" })))).toBe(true);
});

it("the minutes run is followed as any reply: the conversation's run and messages read again", () => {
  const qc = new QueryClient();
  const spy = vi.spyOn(qc, "invalidateQueries");
  followMinutes(qc, "m");
  expect(spy.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
    ["active-run", "m"],
    ["messages", "m"],
  ]);
});

it("회의록 다시 만들기: the failed attempt seen is sent, the answer shown, the stream opened again", async () => {
  const { meetingsApi } = await import("../src/api.js");
  const next = view({ minutes: { runId: null, artifactId: null, attempt: 1 }, finalPass: "final" });
  const call = vi.spyOn(meetingsApi, "retryMinutes").mockResolvedValue(next);
  const qc = new QueryClient();
  const reopen = vi.fn();
  await retryMinutes(qc, "m", 0, reopen);
  expect(call).toHaveBeenCalledWith("m", 0);
  expect(qc.getQueryData(["meeting", "m"])).toEqual(next);
  expect(reopen).toHaveBeenCalledTimes(1);
  // Refused: nothing reopened.
  call.mockRejectedValueOnce(new Error("409"));
  await expect(retryMinutes(qc, "m", 1, reopen)).rejects.toThrow("409");
  expect(reopen).toHaveBeenCalledTimes(1);
});
