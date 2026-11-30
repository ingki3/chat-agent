import { expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MeetingPanel } from "../src/meeting/Meeting.js";

/**
 * 회의록 모드's panel (#273, PR #274 review r7 — Codex's tests, ported): the length shown. While this tab still sends
 * its last piece: the moment its microphone closed; once the server has the final length: that length, the same in
 * every tab.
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

function render(client: QueryClient, id: string, view: Record<string, unknown>) {
  client.setQueryData(["meeting", id], {
    conversationId: id,
    version: 0,
    pieces: { received: 0, done: 0, failed: 0, missing: 0, pending: 0, waiting: 0 },
    transcribedUntilMs: 0,
    expectedLastSeq: null,
    errorCode: null,
    ...view,
  });
  const html = renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(MeetingPanel, { conversationId: id })),
  );
  return html.match(/data-testid="meeting-elapsed">([^<]+)/)?.[1];
}

it("a decoded 30-second final upload shows its length through finishing (a tab that did not record)", () => {
  const client = new QueryClient();
  const shown = ["finishing", "ended"].map((status) =>
    render(client, "m", {
      status,
      startedAt: 0,
      endedAt: status === "ended" ? 30_000 : null,
      recordingEndedAt: 30_000,
      recordedSeconds: 30,
    }),
  );
  expect(shown).toEqual(["30초", "30초"]);
});

it("the tab that recorded shows the server's verified length once the meeting ended (299.9 s, not 5:00)", async () => {
  const { recorder } = await import("../src/meeting/recorder.js");
  const { meetingsApi } = await import("../src/api.js");
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["fixture"]) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.spyOn(meetingsApi, "upload").mockResolvedValue({} as never);
  vi.spyOn(meetingsApi, "finish").mockResolvedValue({} as never);
  const track = { addEventListener() {}, stop: vi.fn() };
  const client = new QueryClient();
  const ended = {
    status: "ended",
    startedAt: 1000,
    endedAt: 301_050,
    recordingEndedAt: 300_900,
    recordedSeconds: 299.9,
  };
  try {
    vi.setSystemTime(1000);
    recorder.begin({ getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream, {
      conversationId: "m2",
      session: "s",
      pieceSeconds: 30,
      maxSeconds: 7200,
    });
    await vi.advanceTimersByTimeAsync(299_999);
    vi.setSystemTime(301_000);
    // While its last piece is still on its way: the moment the microphone closed (5:00 by this tab's clock).
    const finishing = recorder.finish();
    expect(
      render(client, "m2", {
        ...ended,
        status: "finishing",
        endedAt: null,
        recordedSeconds: 269.9,
        lengthFinal: false,
        pieces: { received: 9, done: 9, failed: 0, missing: 0, pending: 0, waiting: 1 },
      }),
    ).toBe("5분 0초");
    await vi.runAllTimersAsync();
    await finishing;
    expect(recorder.snapshot()?.phase).toBe("done");
    // Ended: the server's length, in this tab as in any other.
    expect([render(client, "m2", ended), render(client, "other", ended)]).toEqual(["4분 59초", "4분 59초"]);
    // Review r8: still `finishing` (the last speaker step runs), every piece through lastSeq decoded — the server's
    // length too; only while the last piece is not yet decoded does this tab keep the moment it closed.
    const speakers = {
      ...ended,
      status: "finishing",
      endedAt: null,
      expectedLastSeq: 10,
      pieces: { received: 10, done: 10, failed: 0, missing: 0, pending: 1, waiting: 0 },
    };
    expect([
      render(client, "m2", { ...speakers, lengthFinal: true }),
      render(client, "other", { ...speakers, lengthFinal: true }),
      render(client, "m2", { ...speakers, lengthFinal: false, recordedSeconds: 269.9 }),
    ]).toEqual(["4분 59초", "4분 59초", "5분 0초"]);
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("review r9/r10: a finishing response without lengthFinal parses through the real API and keeps the recording tab at 30초", async () => {
  const { recorder } = await import("../src/meeting/recorder.js");
  const { meetingsApi } = await import("../src/api.js");
  // Codex's response, as the server would send it: the last piece received, not yet decoded, nothing waiting — and no
  // `lengthFinal`.
  const body = {
    conversationId: "m3",
    status: "finishing",
    startedAt: 0,
    endedAt: null,
    recordingEndedAt: 0,
    recordedSeconds: 0,
    expectedLastSeq: 1,
    pieces: { received: 1, done: 0, failed: 0, missing: 0, pending: 1, waiting: 0 },
    transcribedUntilMs: 0,
    version: 0,
    errorCode: null,
  };
  const fetched: string[] = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    fetched.push(String(input));
    return Promise.resolve(
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
    );
  });
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  class FakeRecorder {
    state = "inactive";
    ondataavailable?: (e: { data: Blob }) => void;
    onstop?: () => void;
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      this.ondataavailable?.({ data: new Blob(["fixture"]) });
      this.onstop?.();
    }
  }
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.spyOn(meetingsApi, "upload").mockResolvedValue({} as never);
  vi.spyOn(meetingsApi, "finish").mockResolvedValue({} as never);
  const track = { addEventListener() {}, stop: vi.fn() };
  const client = new QueryClient();
  try {
    vi.setSystemTime(0);
    recorder.begin({ getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream, {
      conversationId: "m3",
      session: "s",
      pieceSeconds: 30,
      maxSeconds: 7200,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const finishing = recorder.finish();
    await vi.runAllTimersAsync();
    await finishing;
    // Through the real request and the shared schema (`MeetingView.parse`): it parses, the field left absent.
    const view = await meetingsApi.view("m3");
    expect(fetched).toEqual(["/api/meetings/m3"]);
    expect(view.status).toBe("finishing");
    expect("lengthFinal" in view).toBe(false);
    client.setQueryData(["meeting", "m3"], view);
    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(MeetingPanel, { conversationId: "m3" })),
    );
    expect(html.match(/data-testid="meeting-elapsed">([^<]+)/)?.[1]).toBe("30초");
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
