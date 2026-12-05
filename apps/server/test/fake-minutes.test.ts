import { afterEach, expect, it, vi } from "vitest";
import { MEETING_MINUTES_PROMPT, type MeetingTranscript, type MeetingView } from "@agentlee/shared";
import { answerMeetingTool } from "../src/meetings/live.js";
import type { StartContext } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";

/**
 * 회의록 모드 (#273 stage ④, PR #278 review r4): the FakeRuntime's minutes read the whole transcript, page by page, to
 * the last `next.cursor` — no page cap — and make the artifact only then. The MCP server is a mock transport answering
 * `meeting_transcript` with the real page function (`answerMeetingTool`), so a two-hour meeting's 100-odd pages stay
 * fast.
 */

afterEach(() => vi.unstubAllGlobals());

/** A meeting of `pieces` done pieces, two segments each of ~2,000 units (three lines a page): its view and transcript. */
function meeting(pieces: number): { view: MeetingView; transcript: MeetingTranscript } {
  const transcript: MeetingTranscript = {
    version: 1,
    pieces: Array.from({ length: pieces }, (_, i) => ({
      seq: i + 1,
      status: "done" as const,
      errorCode: null,
      segments: [0, 1].map((k) => ({
        startMs: (i * 30 + k * 15) * 1000,
        endMs: (i * 30 + k * 15 + 14) * 1000,
        text: `${i === pieces - 1 && k === 1 ? "끝표식" : `조각${i + 1}-${k}`} ${"가".repeat(2100)}`,
        speaker: k,
      })),
    })),
  };
  const view: MeetingView = {
    conversationId: "m",
    status: "finalizing",
    startedAt: 0,
    endedAt: pieces * 30_000,
    recordingEndedAt: pieces * 30_000,
    recordedSeconds: pieces * 30,
    lengthFinal: true,
    expectedLastSeq: pieces,
    pieces: { received: pieces, done: pieces, failed: 0, missing: 0, pending: 0, waiting: 0 },
    transcribedUntilMs: pieces * 30_000,
    version: 1,
    errorCode: null,
    finalPass: "final",
    minutes: { runId: "r", artifactId: null, attempt: 0 },
  };
  return { view, transcript };
}

/** A mock MCP transport: `meeting_transcript` by the real page function, `artifact_create` recorded. */
function transport(m: ReturnType<typeof meeting>, o: { loop?: boolean } = {}) {
  const pages: unknown[] = [];
  const artifacts: { content: string }[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
    const { params } = JSON.parse(init.body) as {
      params: { name: string; arguments: Record<string, unknown> };
    };
    let output: unknown;
    if (params.name === "meeting_transcript") {
      const a = answerMeetingTool(m.view, m.transcript, params.arguments);
      if (!a.ok) throw new Error("bad input");
      // A server answering in a loop: always the same cursor.
      output = o.loop ? { ...a.output, next: { cursor: "1.0" } } : a.output;
      pages.push(params.arguments.cursor ?? null);
    } else {
      artifacts.push(params.arguments as { content: string });
      output = { artifactId: "art-1" };
    }
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ text: JSON.stringify(output) }] } }),
      {
        headers: { "content-type": "application/json" },
      },
    );
  });
  return { pages, artifacts };
}

async function minutesTurn(): Promise<string> {
  const rt = new FakeRuntime({ runTools: true });
  const ctx = {
    conversationId: "m",
    userId: "u",
    history: [],
    systemPrompt: "",
    model: "fake-large",
    mcp: { url: "http://mcp.invalid/mcp", token: "t" },
  } as unknown as StartContext;
  const s = await rt.start(ctx);
  const turn = s.turn({ text: MEETING_MINUTES_PROMPT, model: "fake-large" } as never);
  let text = "";
  for await (const e of turn.events) if (e.type === "text_delta") text += e.text;
  return text;
}

it("more than 100 pages: read to the last cursor, then one artifact with the last page's line", async () => {
  const m = meeting(151);
  const t = transport(m);
  const text = await minutesTurn();
  // 302 lines of ~2,000 units, three a page: 101 pages, every one read once.
  expect(t.pages.length).toBe(101);
  expect(new Set(t.pages.map(String)).size).toBe(101);
  expect(t.artifacts).toHaveLength(1);
  expect(t.artifacts[0]!.content).toContain("끝표식");
  expect(t.artifacts[0]!.content).toContain("대본 101쪽");
  expect(text).toContain("회의록을 만들었어요.");
});

it("an answer that loops (a cursor seen again): no minutes, never a read without end", async () => {
  const t = transport(meeting(3), { loop: true });
  const text = await minutesTurn();
  expect(t.pages.length).toBe(2);
  expect(t.artifacts).toHaveLength(0);
  expect(text).toContain("대본을 끝까지 읽지 못해 회의록을 만들지 않았어요.");
});
