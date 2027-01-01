import { afterEach, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { MeetingTranscript, MeetingView } from "@agentlee/shared";
import {
  followMinutes,
  MeetingPanel,
  meetingStatusText,
  minutesChanged,
  minutesKeyOf,
  retryMinutes,
  retryPending,
  takeAnswer,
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

function render(v: MeetingView, transcript?: MeetingTranscript) {
  const client = new QueryClient();
  client.setQueryData(["meeting", v.conversationId], v);
  if (transcript) client.setQueryData(["meeting-transcript", v.conversationId], transcript);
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

it("#301 T9: back at a meeting this page has no recorder of (reloaded) — said, 녹음 중단 the way out, never 회의 종료 or a level", () => {
  const html = render(view({ status: "recording", endedAt: null, recordingEndedAt: null }));
  expect(status(html)).toBe("녹음 중");
  expect(html).toContain("이 창에서는 녹음하고 있지 않아요.");
  expect(html).toMatch(/data-testid="meeting-stop">녹음 중단</);
  for (const none of ["meeting-finish", "meeting-level", "meeting-tab-lost"])
    expect(html).not.toContain(none);
  // Once it is over: neither said nor offered.
  const over = render(view({}));
  for (const none of ["meeting-elsewhere", "meeting-stop"]) expect(over).not.toContain(none);
});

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
    "받아쓰기 · 화자 구분을 마쳤어요(전체 녹음 기준). 이름은 회의록을 만들 때 대화에서 찾아요.",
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

it("replan RP2: read again whenever the minutes' state differs from the one applied — the first one too, unless it records", () => {
  const waiting = view({ finalPass: "final" });
  const writing = view({ finalPass: "final", minutes: { runId: "r1", artifactId: null, attempt: 0 } });
  const done = view({ status: "done", minutes: { runId: "r1", artifactId: "a", attempt: 0 } });
  // The first state seen: anything but a recording counts as a change.
  expect([minutesChanged(null, done), minutesChanged(null, waiting)]).toEqual([true, true]);
  expect(minutesChanged(null, view({ status: "recording" }))).toBe(false);
  expect(minutesChanged(null, view({ status: "finishing" }))).toBe(false);
  expect(minutesChanged(minutesKeyOf(waiting), writing)).toBe(true);
  expect(minutesChanged(minutesKeyOf(writing), done)).toBe(true);
  expect(minutesChanged(minutesKeyOf(done), done)).toBe(false);
  // After the first state, any other key is a change — recording to finishing too (review r4).
  const rec = view({ status: "recording" });
  expect(minutesChanged(minutesKeyOf(rec), view({ status: "finishing" }))).toBe(true);
  expect(minutesChanged(minutesKeyOf(rec), rec)).toBe(false);
  // Another attempt failing as the one before did: the attempt and the run differ.
  const failed0 = view({ status: "failed", minutes: { runId: "r0", artifactId: null, attempt: 0 } });
  const failed1 = view({ status: "failed", minutes: { runId: "r1", artifactId: null, attempt: 1 } });
  expect(minutesChanged(minutesKeyOf(failed0), failed1)).toBe(true);
});

it("the minutes run is followed as any reply: both standard queries read again, a read under way cancelled", async () => {
  const qc = new QueryClient();
  const cancel = vi.spyOn(qc, "cancelQueries");
  const spy = vi.spyOn(qc, "refetchQueries");
  followMinutes(qc, "m");
  await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(2));
  expect(cancel.mock.calls.map((c) => c[0]?.queryKey)).toEqual([
    ["messages", "m"],
    ["active-run", "m"],
  ]);
  expect(spy.mock.calls.map((c) => [c[0]?.queryKey, c[1]])).toEqual([
    [["messages", "m"], { cancelRefetch: true }],
    [["active-run", "m"], { cancelRefetch: true }],
  ]);
});

/** The conversation's messages as the page reads them (the standard infinite query), from a server that changes. */
function messagesQuery(qc: QueryClient, server: { items: unknown[] }, hold?: Promise<void>) {
  let calls = 0;
  const obs = new InfiniteQueryObserver(qc, {
    queryKey: ["messages", "m"],
    queryFn: async () => {
      const first = ++calls === 1;
      const items = [...server.items];
      if (first && hold) await hold;
      return { items };
    },
    initialPageParam: undefined as number | undefined,
    getNextPageParam: () => undefined,
  });
  const unsubscribe = obs.subscribe(() => {});
  return { calls: () => calls, unsubscribe };
}
const cached = (qc: QueryClient) =>
  (qc.getQueryData<{ pages: { items: unknown[] }[] }>(["messages", "m"])?.pages ?? []).flatMap(
    (p) => p.items,
  );

it("replan RP2: the page's first read answers after the done snapshot — read again, the cache ends as the server", async () => {
  const qc = new QueryClient();
  const server = { items: [] as unknown[] };
  let answer!: () => void;
  const q = messagesQuery(qc, server, new Promise<void>((r) => (answer = r)));
  // The first read left before the minutes were made; meanwhile they are (the request, the reply with its card).
  server.items = [{ id: "u" }, { id: "a", parts: [{ type: "artifact_ref", artifactId: "art" }] }];
  // The first live state: done.
  const done = view({ status: "done", minutes: { runId: "r1", artifactId: "art", attempt: 0 } });
  expect(minutesChanged(null, done)).toBe(true);
  followMinutes(qc, "m");
  answer();
  await vi.waitFor(() => expect(cached(qc)).toEqual(server.items));
  expect(q.calls()).toBe(2);
  q.unsubscribe();
});

it("replan RP2: only an earlier failed attempt in the cache while the current one fails — read again to the server's", async () => {
  const qc = new QueryClient();
  const server = { items: [{ id: "u0" }, { id: "a0" }] as unknown[] };
  const q = messagesQuery(qc, server);
  await vi.waitFor(() => expect(cached(qc)).toHaveLength(2));
  const before = view({ status: "failed", minutes: { runId: "r0", artifactId: null, attempt: 0 } });
  // Another tab made the minutes again; that attempt failed too.
  server.items = [...server.items, { id: "u1" }, { id: "a1" }];
  const now = view({ status: "failed", minutes: { runId: "r1", artifactId: null, attempt: 1 } });
  expect(minutesChanged(minutesKeyOf(before), now)).toBe(true);
  followMinutes(qc, "m");
  await vi.waitFor(() => expect(cached(qc)).toEqual(server.items));
  q.unsubscribe();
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

it("#660: 회의록 다시 만들기 is under way until the state shown is a later attempt's, whatever was answered before", async () => {
  const { meetingsApi } = await import("../src/api.js");
  const at = (attempt: number, status: MeetingView["status"]) =>
    view({ status, minutes: { runId: null, artifactId: null, attempt } });
  const qc = new QueryClient();
  const key = ["meeting", "m"];
  const pending = () => retryPending(1, qc.getQueryData<MeetingView>(key));
  qc.setQueryData(key, at(1, "failed"));
  vi.spyOn(meetingsApi, "retryMinutes").mockImplementation(async () => {
    // The stream's late state of the attempt that failed comes before the answer.
    qc.setQueryData(key, at(1, "failed"));
    return at(2, "finalizing");
  });
  const reopen = vi.fn();
  await retryMinutes(qc, "m", 1, reopen);
  expect(reopen).toHaveBeenCalledTimes(1);
  expect(pending()).toBe(true);
  // The new connection's first state.
  qc.setQueryData(key, at(2, "finalizing"));
  expect(pending()).toBe(false);
  // That attempt failed too; nothing pressed.
  expect(retryPending(1, at(2, "failed"))).toBe(false);
  expect(retryPending(null, at(1, "failed"))).toBe(false);
});

it("#660: an answer that comes after another state is dropped — even one the same as before; else it is shown", async () => {
  const qc = new QueryClient();
  const key = ["meeting", "m"];
  const [old, now] = [
    view({ status: "stopped" }),
    view({ status: "stopped", names: [{ speaker: 1, name: "김서연" }] }),
  ];
  let answer!: (v: MeetingView) => void;
  const ask = () => new Promise<MeetingView>((ok) => (answer = ok));
  for (const state of [now, { ...now }]) {
    const late = takeAnswer(qc, "m", ask);
    qc.setQueryData(key, state);
    answer(old);
    await late;
    expect(qc.getQueryData(key)).toEqual(now);
  }
  const alone = takeAnswer(qc, "m", ask);
  answer(old);
  await alone;
  expect(qc.getQueryData(key)).toEqual(old);
  // Two asked at once: the first answer is the state; the other, asked before it came, is dropped.
  const first = takeAnswer(qc, "m", ask);
  const one = answer;
  const second = takeAnswer(qc, "m", ask);
  answer(now);
  await second;
  one(old);
  await first;
  expect(qc.getQueryData(key)).toEqual(now);
});

it("#660 P1-1: a state newer than the words shown: no written name on them, nothing to write; the same version: both", () => {
  const words: MeetingTranscript = {
    version: 3,
    pieces: [
      {
        seq: 1,
        status: "done",
        errorCode: null,
        segments: [{ startMs: 0, endMs: 1000, speaker: 0, text: "시작하죠." }],
      },
    ],
  };
  const at = (version: number) =>
    render(
      view({ status: "done", finalPass: "final", version, names: [{ speaker: 0, name: "홍길동" }] }),
      words,
    );
  expect(at(5)).toContain("시작하죠.");
  expect(at(5)).not.toMatch(/홍길동|이름 고치기/);
  expect(at(3)).toMatch(/이름 고치기[^]*홍길동|홍길동[^]*이름 고치기/);
});
