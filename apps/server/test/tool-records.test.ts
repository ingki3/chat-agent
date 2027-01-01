import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillResult } from "@agentlee/mcp-tools";
import { McpTokens } from "../src/isolation/tokens.js";
import { sanitizeRecord } from "../src/logging.js";
import { McpService, type McpServiceOptions } from "../src/mcp/service.js";
import { registerToolNames } from "../src/observability/policy.js";

/**
 * What every tool call leaves behind (#689): the log line — event, fields, values — and the admin's recent error, in
 * that order and before the answer. The tools themselves are stubbed (each has its own test file); the values are
 * raw, as handed to the log, and every one must pass the log's own policy.
 */

type Fields = Record<string, unknown>;
type Level = "info" | "warn" | "error";
type Seen = [Level, string, Fields] | ["recent error", Fields];
type Host = { runTool: (name: string, input: Fields, scope: object) => Promise<SkillResult> };

const ok = (output: unknown = {}) => ({ ok: true, output });
const no = (code: string) => ({ ok: false, code });

/** The service's own method behind each tool; `images` and `meetings` are given to the service instead. */
const METHOD: Record<string, string> = {
  memory_list: "callMemoryTool",
  memory_propose: "callMemoryTool",
  schedule_create: "callScheduleTool",
  file_list: "callFileTool",
  file_read: "callFileTool",
  file_cite: "callFileTool",
  image_generate: "callMediaTool",
  speech_generate: "callMediaTool",
  meeting_transcript: "meetings",
  meeting_speaker_names: "meetings",
  finance_chart: "callFinanceChart",
  kr_quote: "callFinanceTool",
  sources_list: "callCitationTool",
  cite: "callCitationTool",
  artifact_read: "callArtifactTool",
  python_run: "callPythonTool",
  audio_transcribe: "callAudioTool",
  youtube_audio_fetch: "callYoutubeTool",
  web_image_attach: "images",
  doc_create: "callDocTool",
  xlsx_fill: "callDocTool",
  web_fetch: "callTool",
};
/** The tools whose failures join the admin's recent errors. */
const LISTED = [
  "finance_chart",
  "kr_quote",
  "python_run",
  "audio_transcribe",
  "youtube_audio_fetch",
  "image_generate",
  "speech_generate",
];
// The web tools are not offered without a web service here: their names are still ours.
registerToolNames(Object.keys(METHOD));

/** How long every stubbed tool takes, on a clock that moves only then. */
const TOOK_MS = 1234;
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

/** One call of `tool` whose own method (`METHOD`) gives `result`; what was recorded and what was answered. */
async function call(tool: string, result: object | Error, o: { input?: Fields; stopped?: boolean } = {}) {
  const stub = METHOD[tool]!;
  const seen: Seen[] = [];
  const log = (level: Level) => (fields: Fields, event: string) => void seen.push([level, event, fields]);
  const scope = {
    userId: crypto.randomUUID(),
    conversationId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
  };
  const tokens = new McpTokens();
  tokens.issue(scope);
  const give = () => {
    vi.setSystemTime(Date.now() + TOOK_MS);
    if (o.stopped) tokens.revokeRun(scope.runId);
    if (result instanceof Error) throw result;
    return result;
  };
  const present = {} as never;
  const opts: McpServiceOptions = {
    skills: [],
    log: { info: log("info"), warn: log("warn"), error: log("error") } as never,
    errors: { record: (e: Fields) => void seen.push(["recent error", e]) } as never,
    finance: { secrets: {} },
    artifacts: present,
    memory: present,
    docs: present,
    scheduleProposals: present,
    scratchpad: present,
    audio: present,
    youtube: present,
    media: present,
    files: { tools: present, citations: present },
    meetings: () => ({ readableBy: () => true, readTool: give, nameTool: give }) as never,
  };
  const svc = new McpService(tokens, { byId: () => ({ active: true }) as never }, opts);
  if (stub === "images") Object.assign(svc, { webImages: { attach: async () => give() } });
  else if (stub !== "meetings") {
    // The synchronous ones must not answer with a promise.
    const sync = /Memory|Citation|Schedule|Artifact/.test(stub);
    Object.assign(svc, { [stub]: sync ? give : async () => give() });
  }
  const answer = await (svc as unknown as { host(): Host }).host().runTool(tool, o.input ?? {}, scope);
  return { seen: [...seen], answer, scope };
}

/** The whole log entry: the six fields every tool has, and its own. */
function expectLog(
  entry: Seen | undefined,
  scope: object,
  want: { event: string; tool: string; ok: boolean; own: Fields },
) {
  const fields = entry?.[2] as Fields;
  expect(entry).toStrictEqual([
    want.ok ? "info" : "warn",
    want.event,
    {
      ...scope,
      tool: want.tool,
      status: want.ok ? "ok" : "error",
      durationMs: TOOK_MS,
      ...want.own,
    },
  ]);
  // None of it is dropped on its way into the log file.
  expect(sanitizeRecord({ ...fields, msg: want.event })).toStrictEqual({ ...fields, msg: want.event });
}

describe("what a tool call records (#689)", () => {
  // [tool, what its method gives, the event, its own fields, the call's input]
  const CALLS: [string, { ok: boolean; code?: string; count?: number }, string, Fields, Fields?][] = [
    ["memory_list", ok(), "memory.proposed", { memoryCode: "memory_ok" }],
    ["memory_propose", ok(), "memory.proposed", { memoryCode: "memory_ok" }],
    ["memory_propose", no("memory_bad_input"), "memory.proposed", { memoryCode: "memory_bad_input" }],
    ["schedule_create", ok(), "schedule.proposed", {}],
    ["schedule_create", no("cron_invalid"), "schedule.proposed", { scheduleCode: "cron_invalid" }],
    // No status in its answer: no code field at all.
    ["file_list", ok({ files: [] }), "file.tool_finished", {}],
    ["file_cite", ok({ status: "verified" }), "file.tool_finished", { fileToolCode: "verified" }],
    ["file_read", no("file_not_found"), "file.tool_finished", { fileToolCode: "file_not_found" }],
    ["image_generate", ok(), "media.finished", { mediaCode: "media_ok" }],
    ["speech_generate", ok(), "media.finished", { mediaCode: "media_ok" }],
    ["image_generate", no("media_failed"), "media.finished", { mediaCode: "media_failed" }],
    ["speech_generate", no("media_failed"), "media.finished", { mediaCode: "media_failed" }],
    ["meeting_transcript", { ...ok(), count: 3 }, "meeting.transcript_read", { count: 3 }],
    [
      "meeting_transcript",
      no("meeting_not_allowed"),
      "meeting.transcript_read",
      { meetingCode: "meeting_not_allowed" },
    ],
    ["meeting_speaker_names", { ...ok(), count: 2 }, "meeting.names", { count: 2 }],
    [
      "meeting_speaker_names",
      no("meeting_not_allowed"),
      "meeting.names",
      { meetingCode: "meeting_not_allowed" },
    ],
    ["finance_chart", ok(), "finance.finished", {}],
    ["finance_chart", no("finance_timeout"), "finance.finished", { financeCode: "finance_timeout" }],
    ["kr_quote", ok(), "finance.finished", {}],
    ["kr_quote", no("finance_timeout"), "finance.finished", { financeCode: "finance_timeout" }],
    ["sources_list", ok({ sources: [] }), "citation.finished", {}],
    ["cite", ok({ status: "verified" }), "citation.finished", { citeCode: "verified" }],
    ["cite", no("cite_limit"), "citation.finished", { citeCode: "cite_limit" }],
    ["artifact_read", ok(), "artifact.finished", {}],
    ["artifact_read", no("artifact_limit"), "artifact.finished", { artifactCode: "artifact_limit" }],
    ["python_run", ok({ status: "ok" }), "python.finished", { pythonCode: "python_ok" }],
    ["python_run", ok({ status: "error" }), "python.finished", { pythonCode: "python_error" }],
    ["python_run", no("python_timeout"), "python.finished", { pythonCode: "python_timeout" }],
    [
      "audio_transcribe",
      ok({ stt: "local", diarization: "off" }),
      "audio.finished",
      { audioCode: "audio_ok", audioStt: "local", audioDiarization: "off" },
    ],
    ["audio_transcribe", no("audio_cancelled"), "audio.finished", { audioCode: "audio_cancelled" }],
    ["youtube_audio_fetch", ok(), "youtube.finished", { youtubeCode: "youtube_ok" }],
    ["youtube_audio_fetch", no("youtube_failed"), "youtube.finished", { youtubeCode: "youtube_failed" }],
    ["web_image_attach", ok(), "web.finished", {}],
    ["web_image_attach", no("web_image_none"), "web.finished", { webCode: "web_image_none" }],
    ["web_fetch", ok(), "web.finished", {}],
    ["web_fetch", no("web_blocked"), "web.finished", { webCode: "web_blocked" }],
    ["doc_create", ok(), "doc.finished", { docCode: "doc_ok", docKind: "docx" }, { kind: "docx" }],
    ["doc_create", no("doc_bad_input"), "doc.finished", { docCode: "doc_bad_input" }],
    ["xlsx_fill", ok(), "doc.finished", { docCode: "doc_ok", docKind: "xlsx" }],
  ];
  const listed = (tool: string, code: string, scope: object) => [
    "recent error",
    { source: "tool", code, category: "tool", tool, ...scope },
  ];

  it.each(CALLS)("%s → %o: one %s line, then its recent error", async (tool, result, event, own, input) => {
    const r = await call(tool, result, input ? { input } : {});
    expectLog(r.seen[0], r.scope, { event, tool, ok: result.ok, own });
    const kept = !result.ok && LISTED.includes(tool);
    expect(r.seen.slice(1)).toStrictEqual(kept ? [listed(tool, result.code!, r.scope)] : []);
    expect(r.answer).toMatchObject(result.ok ? { ok: true } : no(result.code!));
  });

  it("a stopped run: only the chart leaves its failure out of the recent errors (#402)", async () => {
    for (const [tool, result] of CALLS.filter(([t, r]) => !r.ok && LISTED.includes(t))) {
      const r = await call(tool, result, { stopped: true });
      expect(r.seen[0]![0], tool).toBe("warn");
      expect(r.seen.slice(1), tool).toStrictEqual(
        tool === "finance_chart" ? [] : [listed(tool, result.code!, r.scope)],
      );
    }
  });

  it.each([
    ["youtube_audio_fetch", "youtube.finished", "youtubeCode", "youtube_secret_blocked", "youtube_failed"],
    ["image_generate", "media.finished", "mediaCode", "media_secret_blocked", "media_failed"],
    ["web_image_attach", "web.finished", "webCode", "web_secret_blocked", "web_blocked"],
  ])("%s refusing a secret: %s says why, the model is told less", async (tool, event, field, code, told) => {
    const r = await call(tool, no(code));
    expectLog(r.seen[0], r.scope, { event, tool, ok: false, own: { [field]: code } });
    expect(r.seen.slice(1)).toStrictEqual(LISTED.includes(tool) ? [listed(tool, code, r.scope)] : []);
    expect(r.answer).toStrictEqual(no(told));
  });

  it("an unexpected speech failure is recorded as a failed one (#478)", async () => {
    const tool = "speech_generate";
    const r = await call(tool, new Error("boom"));
    expectLog(r.seen[0], r.scope, {
      event: "media.finished",
      tool,
      ok: false,
      own: { mediaCode: "media_failed" },
    });
    expect(r.seen.slice(1)).toStrictEqual([listed(tool, "media_failed", r.scope)]);
    expect(r.answer).toMatchObject(no("media_failed"));
  });
});
