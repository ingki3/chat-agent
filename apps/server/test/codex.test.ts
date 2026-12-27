import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import dns from "node:dns/promises";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExitUnconfirmedError,
  RuntimeFailure,
  SessionGoneError,
  type RuntimeEvent,
  type StartContext,
} from "../src/runtime/adapter.js";
import {
  CA_BUNDLE,
  CODEX_MODELS,
  CodexAdapter,
  codexBinary,
  codexEnv,
  RpcError,
  threadNotFound,
  type CodexAdapterOptions,
  type CodexChild,
} from "../src/runtime/codex.js";
import { LinkedFolderError, startedHere } from "../src/runtime/forget.js";
import crypto from "node:crypto";
import { codexConnectionFor } from "../src/runtime/codex-config.js";
import { UserStore } from "../src/auth/users.js";
import { ConnectionStore } from "../src/connections/store.js";
import { AppEvents } from "../src/events.js";
import { CODEX_NOTIFICATION_SCOPE } from "../src/runtime/codex-protocol.js";
import { CODEX_BUILTIN_TOOLS, CODEX_DISABLED_FEATURES, codexConfigToml } from "../src/runtime/lockdown.js";
import { runIsolated, spawnIsolated, type SpawnIsolatedOptions } from "../src/isolation/sandbox.js";
import { CODEX_EGRESS_HOSTS, CODEX_LOGIN_EGRESS_HOSTS, EgressService } from "../src/isolation/egress.js";
import { CodexDeviceLogin } from "../src/runtime/codex-login.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { McpService } from "../src/mcp/service.js";
import {
  cx,
  neverCreated,
  newLog,
  recordingSpawn,
  replaySpawn,
  type RecordedTurn,
  type Recording,
  type ReplayLog,
} from "./helpers/codex-replay.js";
import { offeredTools, promptText, sse, startFakeResponses } from "./helpers/fake-responses.js";
import { runtimeContract } from "./helpers/runtime-contract.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { CALL_TOO_LARGE } from "./helpers/too-large.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { CSRF_HEADER, type Run } from "@agentlee/shared";
import { RuntimeRegistry, type RuntimeAdapter } from "../src/runtime/adapter.js";
import recorded from "./fixtures/codex-contract.json" with { type: "json" };

const isMac = process.platform === "darwin";
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-test-"));
  dirs.push(d);
  return d;
};

const KEY = "sk-proj-TESTKEY" + "x".repeat(30);
/** A trimmed catalog in the shape the binary ships (the real one is checked on macOS below). */
const CATALOG = {
  models: CODEX_MODELS.map((m) => ({
    slug: m.id,
    tool_mode: "code_mode_only",
    multi_agent_version: "v2",
    apply_patch_tool_type: "freeform",
    experimental_supported_tools: ["clock"],
    supports_search_tool: true,
    base_instructions: "You are Codex.",
  })),
};
function adapter(
  rec: Recording,
  o: { noConnection?: boolean; root?: string; replay?: Parameters<typeof replaySpawn>[2] } & Partial<
    Pick<CodexAdapterOptions, "egress">
  > = {},
) {
  const root = o.root ?? tmp();
  const log: ReplayLog = newLog();
  const a = new CodexAdapter({
    connection: () =>
      o.noConnection
        ? undefined
        : { id: "c1", dir: path.join(root, "conn"), auth: { kind: "api_key", apiKey: KEY } },
    spawn: replaySpawn(rec, log, o.replay),
    bundledCatalog: async () => CATALOG,
    executable: "/nonexistent/codex",
    ...(o.egress ? { egress: o.egress } : {}),
  });
  return { a, log, root };
}

const ctx = (
  over: Partial<Omit<StartContext, "mcp">> & { mcp?: StartContext["mcp"] | undefined } = {},
): StartContext => ({
  conversationId: "c-1",
  userId: "u-mom",
  history: [],
  systemPrompt: "You are Agent Lee.",
  model: "gpt-6.1-sol",
  tools: ["echo_time"],
  mcp: { url: "http://127.0.0.1:45678/mcp", token: "run-token-abc" },
  ...(over as Partial<StartContext>),
});

async function collect(events: AsyncIterable<RuntimeEvent>) {
  const out: RuntimeEvent[] = [];
  for await (const e of events) out.push(e);
  return out;
}
const run = async (msgs: RecordedTurn | Record<string, unknown>[]) => {
  const { a, log } = adapter({ x: msgs as RecordedTurn });
  const s = await a.start(ctx());
  const seen: RuntimeEvent[] = [];
  const done = (async () => {
    for await (const e of s.turn({ text: "x", model: "gpt-6.1-sol" }).events) seen.push(e);
  })();
  return { done, seen, log };
};
const interrupts = (log: ReplayLog) => log.requests.filter((r) => r.method === "turn/interrupt").length;

// --- Contract (#12) against recorded runtime messages ---------------------------------------------------
// The fixture is a HAND-MADE placeholder in the shapes of app-server 0.165.0 until a real recording exists
// (test/record-codex.ts needs credentials, docs/ops.md).
const contract = recorded as unknown as { prompts: Record<string, string>; recording: Recording };
runtimeContract("Codex (recorded — placeholder)", () => adapter(contract.recording).a, {
  short: contract.prompts.short!,
  long: contract.prompts.long!,
  remember: contract.prompts.remember!,
  recall: contract.prompts.recall!,
  recallCheck: (answer) => /토마토/.test(answer),
});

describe("Codex adapter (#16): event translation", () => {
  it("turns app-server messages into our events: text, reasoning, our tools, usage with cache (this turn only)", async () => {
    const { a } = adapter({
      "몇 시야?": [
        cx.item("started", { type: "userMessage", id: "u1" }),
        cx.reasoning("생각 중"),
        cx.mcp("started", { id: "call_1", tool: "echo_time" }),
        // The thread total runs on from earlier turns: 5000 before this turn.
        cx.usage(cx.tokens(5100, 4000, 20), cx.tokens(100, 0, 5)),
        cx.mcp("completed", { id: "call_1", tool: "echo_time", result: { now: "t", userName: "엄마" } }),
        cx.item("started", { type: "agentMessage", id: "m1" }),
        cx.delta("지금은 "),
        cx.delta("9시예요."),
        cx.usage(cx.tokens(5300, 4150, 30), cx.tokens(200, 150, 10)),
        cx.rateLimits(null),
        cx.completed("completed"),
      ],
    });
    const s = await a.start(ctx());
    const ev = await collect(s.turn({ text: "몇 시야?", model: "gpt-6.1-sol" }).events);
    expect(ev).toEqual([
      { type: "reasoning_delta", text: "생각 중" },
      { type: "tool_start", callId: "call_1", name: "echo_time", input: {} },
      { type: "tool_end", callId: "call_1", output: { now: "t", userName: "엄마" } },
      { type: "text_delta", text: "지금은 " },
      { type: "text_delta", text: "9시예요." },
      { type: "usage", inputTokens: 300, outputTokens: 15, cacheReadTokens: 150, cacheWriteTokens: 0 },
    ]);
  });

  it("a token figure codex does not report is left out, not 0 (stored as NULL, #44)", async () => {
    const { a } = adapter({
      x: [
        cx.item("started", { type: "userMessage", id: "u1" }),
        cx.delta("ok"),
        cx.usage({ inputTokens: 50, outputTokens: 4 }, { inputTokens: 50, outputTokens: 4 }),
        cx.completed("completed"),
      ],
    });
    const s = await a.start(ctx());
    const ev = await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    expect(ev.find((e) => e.type === "usage")).toStrictEqual({
      type: "usage",
      inputTokens: 50,
      outputTokens: 4,
      cacheReadTokens: undefined,
      cacheWriteTokens: undefined,
    });
  });

  it("a multi-byte character split across stdout chunks stays whole", async () => {
    const root = tmp();
    const log = newLog();
    const inner = replaySpawn({ x: cx.answer("안녕하세요 반가워요 ") }, log);
    const a = new CodexAdapter({
      connection: () => ({ id: "c", dir: path.join(root, "conn"), auth: { kind: "api_key", apiKey: KEY } }),
      bundledCatalog: async () => CATALOG,
      executable: "/nonexistent/codex",
      spawn: (s) => {
        const child = inner(s);
        const bytes = new PassThrough();
        // Re-deliver the app-server's output one byte at a time.
        child.stdout.on("data", (d: Buffer) => {
          for (const b of d) bytes.write(Buffer.from([b]));
        });
        return Object.assign(Object.create(child) as object, {
          stdin: child.stdin,
          stdout: bytes,
          pid: undefined,
          once: child.once.bind(child),
          kill: child.kill.bind(child),
        }) as typeof child;
      },
    });
    const ev = await collect((await a.start(ctx())).turn({ text: "x", model: "gpt-6.1-sol" }).events);
    expect(ev.flatMap((e) => (e.type === "text_delta" ? [e.text] : [])).join("")).toBe(
      "안녕하세요 반가워요 ",
    );
  });

  it("tool errors stay tool errors", async () => {
    const { done, seen } = await run([
      cx.mcp("started", { id: "t", tool: "echo_time" }),
      cx.mcp("completed", { id: "t", tool: "echo_time", failed: "skill_busy" }),
      cx.completed("completed"),
    ]);
    await done;
    expect(seen[1]).toEqual({ type: "tool_end", callId: "t", output: "skill_busy", isError: true });
  });

  it("anything but the run's own tools on our server stops the turn (runtime_policy) and interrupts codex", async () => {
    const foreign = [
      cx.mcp("started", { id: "f", server: "gmail", tool: "search" }), // another MCP server
      cx.mcp("started", { id: "f", server: "gmail", tool: "echo_time" }), // …even with one of our tool names
      cx.mcp("started", { id: "f", server: "agentlee__extra", tool: "echo_time" }),
      cx.mcp("started", { id: "f", server: "codex", tool: "list_mcp_resources" }), // a built-in
      cx.mcp("started", { id: "f", tool: "read_mcp_resource" }), // our server, but not a tool of this run
      cx.mcp("started", { id: "f", tool: "skill_selftest" }), // our tool, but not allowed for this run
      cx.item("started", { type: "commandExecution", id: "c", command: "ls" }),
      cx.item("started", { type: "fileChange", id: "c" }),
      cx.item("started", { type: "collabAgentToolCall", id: "c", tool: "spawnAgent" }), // a sub-agent
      cx.item("started", { type: "webSearch", id: "c" }),
      cx.item("started", { type: "dynamicToolCall", id: "c", tool: "x" }),
      cx.item("started", { type: "imageView", id: "c", path: "/etc/passwd" }),
      // A message about another thread (a sub-agent's).
      { method: "item/agentMessage/delta", params: { threadId: "other", turnId: "t", delta: "x" } },
    ];
    for (const m of foreign) {
      const { done, seen, log } = await run({
        threadId: cx.threadId,
        turnId: cx.turnId,
        messages: [cx.delta("a "), m, cx.delta("never "), cx.completed("completed")],
        interruptAt: 2,
      });
      await expect(done).rejects.toMatchObject({ code: "runtime_policy" });
      expect(seen.some((e) => e.type === "tool_start")).toBe(false);
      expect(seen).not.toContainEqual({ type: "text_delta", text: "never " });
      expect(interrupts(log)).toBe(1);
    }
  });

  it("a request from the app-server (approval, user input, elicitation) is refused and stops the turn", async () => {
    const { a, log } = adapter(
      { x: { ...cx.answer("a b c d e f g h"), interruptAt: 9 } },
      { replay: { serverRequestAt: { prompt: "x", method: "item/commandExecution/requestApproval" } } },
    );
    const s = await a.start(ctx());
    await expect(collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events)).rejects.toMatchObject({
      code: "runtime_policy",
    });
    expect(interrupts(log)).toBe(1);
  });

  const status = (name: string, threadId: string | null) => ({
    method: "mcpServer/startupStatus/updated",
    params: { threadId, name, status: "ready", error: null, failureReason: null },
  });
  const threadStarted = (id: string) => ({ method: "thread/started", params: { thread: { id, turns: [] } } });

  it("another MCP server, or another thread, while the session opens fails it (runtime_policy)", async () => {
    // Ours, globally (threadId null) or on our thread, and our own thread/started: fine.
    const ok = adapter(
      {},
      {
        replay: {
          atStart: [status("agentlee", null)],
          afterOpen: [threadStarted(cx.threadId), status("agentlee", cx.threadId), status("agentlee", null)],
        },
      },
    );
    await expect(ok.a.start(ctx())).resolves.toBeDefined();
    for (const replay of [
      { atStart: [status("agentlee", null), status("claude.ai Gmail", null)] },
      { afterOpen: [status("claude.ai Gmail", cx.threadId)] },
      { atStart: [threadStarted("01a1c86a-0000-7000-8000-00000000beef")] }, // a thread before ours: not ours
      { afterOpen: [threadStarted("01a1c86a-0000-7000-8000-00000000beef")] },
      { afterOpen: [status("agentlee", "01a1c86a-0000-7000-8000-00000000beef")] },
    ]) {
      const bad = adapter({}, { replay });
      await expect(bad.a.start(ctx()), JSON.stringify(replay)).rejects.toMatchObject({
        code: "runtime_policy",
      });
      expect(bad.log.kills).toBe(1);
    }
  });

  it("a start that fails after thread/start reports its thread first (#54): its state can be forgotten", async () => {
    const { a, root } = adapter(
      {},
      { replay: { atStart: [threadStarted("01a1c86a-0000-7000-8000-00000000beef")] } },
    );
    const reported: string[] = [];
    const marker = "PRIOR-CONTEXT-77d";
    await expect(
      a.start(
        ctx({
          history: [{ role: "user", parts: [{ type: "text", text: marker }] }],
          sessionStarted: (id) => void reported.push(id),
        }),
      ),
    ).rejects.toMatchObject({ code: "runtime_policy" });
    expect(reported).toHaveLength(1);
    const meta = path.join(root, "conn-meta", `${reported[0]}.json`);
    expect(fs.existsSync(meta) ? fs.readFileSync(meta, "utf8") : "").toContain(marker);
    await a.forget(reported[0]!, path.join(root, "conn"));
    expect(fs.existsSync(meta)).toBe(false);
  });

  it("a failed start reports its process too; the thread is live only until that process has exited (#54 r3)", async () => {
    const { a } = adapter(
      {},
      { replay: { atStart: [threadStarted("01a1c86a-0000-7000-8000-00000000beef")], exitDelayMs: 3000 } },
    );
    let id = "";
    let exited: (() => Promise<void>) | undefined;
    const t0 = Date.now();
    await expect(
      a.start(
        ctx({
          sessionStarted: (x, done) => {
            id = x;
            exited = done;
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "runtime_policy" });
    expect(Date.now() - t0).toBeLessThan(2900); // the open stopped waiting…
    expect(startedHere(id)).toBe(true); // …but the process is still there: live
    await exited!();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
    await new Promise((r) => setImmediate(r));
    expect(startedHere(id)).toBe(false); // ended: an orphan for the reconciliation now
  }, 10_000);

  it("a reconciliation find is checked again at the last moment: an owned or live thread is never deleted (#54 r4)", async () => {
    // Found while it was opening (its rollout before the answer), then the start finishes, its row is saved, it
    // closes, it is resumed: the stale find must not delete it — with or without the resume.
    for (const resumeIt of [true, false]) {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const { a, log, root } = adapter({ x: cx.answer("ok") }, { replay: { initializeGate: gate } });
      const dir = path.join(root, "conn");
      const rows = new Set<string>();
      const opening = a.start(ctx());
      await new Promise((r) => setTimeout(r, 20));
      // The reconciliation's job, queued for whatever it saw: it runs on the folder's queue, after the opening.
      let id = "";
      const stillOrphan = () => !rows.has(id) && !startedHere(id);
      release();
      const s = await opening;
      id = s.externalSessionId;
      rows.add(id); // saveSession
      await s.close();
      const resumed = resumeIt ? await a.resume(id, ctx()) : undefined;
      if (resumed) rows.delete(id); // even without its row: live while resumed
      await a.forget(id, dir, { stillOrphan });
      expect(
        log.requests.filter((r) => r.method === "thread/delete"),
        String(resumeIt),
      ).toEqual([]);
      const left = fs.readdirSync(path.join(dir, "codex-home"), { recursive: true }).map(String);
      expect(
        left.filter((n) => n.includes(id)),
        String(resumeIt),
      ).toHaveLength(1);
      expect(fs.existsSync(path.join(root, "conn-meta", `${id}.json`))).toBe(true);
      await resumed?.close();
      // Control: neither owned nor live any more — then it is an orphan and goes.
      rows.delete(id);
      await new Promise((r) => setImmediate(r));
      expect(startedHere(id)).toBe(false);
      await a.forget(id, dir, { stillOrphan });
      expect(log.requests.filter((r) => r.method === "thread/delete")).toHaveLength(1);
      expect(fs.existsSync(path.join(root, "conn-meta", `${id}.json`))).toBe(false);
    }
  });

  it("a resume knows its thread from the first message: another thread right after initialize fails it", async () => {
    const other = "01a1c86a-0000-7000-8000-00000000beef";
    const root = tmp();
    const first = adapter({ x: cx.answer("ok") }, { root });
    const s = await first.a.start(ctx());
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await s.close();
    // Control: messages about our own thread right after initialize are fine.
    const fine = adapter({}, { root, replay: { atStart: [threadStarted(s.externalSessionId)] } });
    await expect(fine.a.resume(s.externalSessionId, ctx())).resolves.toBeDefined();
    for (const m of [
      threadStarted(other),
      { method: "thread/status/changed", params: { threadId: other, status: { type: "active" } } },
      status("agentlee", other),
    ]) {
      const again = adapter({}, { root, replay: { atStart: [m] } });
      await expect(again.a.resume(s.externalSessionId, ctx()), JSON.stringify(m)).rejects.toMatchObject({
        code: "runtime_policy",
      });
      expect(again.log.kills).toBe(1);
    }
  });

  it("items are checked whenever they come: a command while the session opens, a foreign tool between turns", async () => {
    const command = cx.item("started", { type: "commandExecution", id: "c", command: "ls" });
    const opening = adapter({}, { replay: { afterOpen: [command] } });
    await expect(opening.a.start(ctx())).rejects.toMatchObject({ code: "runtime_policy" });
    expect(opening.log.kills).toBe(1);

    const foreign = cx.mcp("started", { id: "f", server: "gmail", tool: "search" });
    const { a, log } = adapter(
      { x: cx.answer("ok "), y: cx.answer("never ") },
      { replay: { afterTurn: [foreign] } },
    );
    const s = await a.start(ctx());
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await new Promise((r) => setTimeout(r, 20));
    expect(log.kills).toBe(1);
    expect(() => s.turn({ text: "y", model: "gpt-6.1-sol" })).toThrow(
      expect.objectContaining({ code: "runtime_policy" }),
    );
    // Our own tool between turns is no breach.
    const ours = adapter(
      { x: cx.answer("ok "), y: cx.answer("fine ") },
      { replay: { afterTurn: [cx.mcp("completed", { id: "t", tool: "echo_time" })] } },
    );
    const s2 = await ours.a.start(ctx());
    await collect(s2.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await new Promise((r) => setTimeout(r, 20));
    expect(await collect(s2.turn({ text: "y", model: "gpt-6.1-sol" }).events)).toContainEqual({
      type: "text_delta",
      text: "fine ",
    });
  });

  it("an MCP server that joins during a turn stops it at once (runtime_policy, interrupted)", async () => {
    for (const late of [status("claude.ai Gmail", null), status("claude.ai Gmail", cx.threadId)]) {
      const { done, seen, log } = await run({
        threadId: cx.threadId,
        turnId: cx.turnId,
        messages: [cx.delta("a "), late, cx.delta("never "), cx.completed("completed")],
        interruptAt: 2,
      });
      await expect(done).rejects.toMatchObject({ code: "runtime_policy" });
      expect(seen).not.toContainEqual({ type: "text_delta", text: "never " });
      expect(interrupts(log)).toBe(1);
    }
  });

  it("an MCP server that joins between turns closes the session: the next turn fails closed", async () => {
    const { a, log } = adapter(
      { x: cx.answer("ok "), y: cx.answer("never ") },
      { replay: { afterTurn: [status("claude.ai Gmail", null)] } },
    );
    const s = await a.start(ctx());
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await new Promise((r) => setTimeout(r, 20));
    expect(log.kills).toBe(1);
    expect(() => s.turn({ text: "y", model: "gpt-6.1-sol" })).toThrow(
      expect.objectContaining({ code: "runtime_policy" }),
    );
  });

  it("notification shapes of 0.165.0: thread ids read where each type keeps them; null = global", async () => {
    const other = "01a1c86a-0000-7000-8000-00000000beef";
    const fine = [
      threadStarted(cx.threadId),
      status("agentlee", null),
      status("agentlee", cx.threadId),
      { method: "warning", params: { threadId: null, message: "x" } },
      { method: "account/rateLimits/updated", params: { rateLimits: {} } },
      { method: "thread/status/changed", params: { threadId: cx.threadId, status: { type: "active" } } },
    ];
    const { done, seen } = await run([...fine, cx.delta("ok"), cx.completed("completed")]);
    await done;
    expect(seen).toEqual([{ type: "text_delta", text: "ok" }]);
    const refused = [
      threadStarted(other), // the id is in params.thread.id
      { method: "warning", params: { threadId: other, message: "x" } },
      { method: "thread/status/changed", params: { threadId: other, status: { type: "active" } } },
      status("agentlee", other),
      { method: "item/agentMessage/delta", params: { turnId: cx.turnId, delta: "x" } }, // threadId missing
      { method: "thread/started", params: {} },
      { method: "brand/new/notification", params: {} }, // not in the pinned protocol
      { method: "process/outputDelta", params: { processId: "p", delta: "x" } },
    ];
    for (const m of refused) {
      const r = await run({
        threadId: cx.threadId,
        turnId: cx.turnId,
        messages: [m, cx.delta("never "), cx.completed("completed")],
        interruptAt: 1,
      });
      await expect(r.done, JSON.stringify(m)).rejects.toMatchObject({ code: "runtime_policy" });
      expect(r.seen).toEqual([]);
    }
  });

  it("usage limits end the turn as a limit; a refused credential fails at once as runtime_auth; other errors fail", async () => {
    const limit = await run([cx.error("usageLimitExceeded"), cx.completed("failed", "usageLimitExceeded")]);
    await limit.done;
    expect(limit.seen.filter((e) => e.type === "limit")).toHaveLength(1);

    const reached = await run([cx.rateLimits("rate_limit_reached"), cx.completed("failed", "other")]);
    await reached.done;
    expect(reached.seen.filter((e) => e.type === "limit")).toHaveLength(1);
    // "Reached" after a turn that still completed: that turn is not limited.
    const after = await run([cx.delta("ok"), cx.rateLimits("rate_limit_reached"), cx.completed("completed")]);
    await after.done;
    expect(after.seen.some((e) => e.type === "limit")).toBe(false);

    const tooMany = await run([
      cx.error({ responseTooManyFailedAttempts: { httpStatusCode: 429 } }),
      cx.completed("failed", { responseTooManyFailedAttempts: { httpStatusCode: 429 } }),
    ]);
    await tooMany.done;
    expect(tooMany.seen.filter((e) => e.type === "limit")).toHaveLength(1);

    // The real binary reports a 401 as "will retry" first and retries for ~40 s: we do not wait for that.
    const auth = await run({
      threadId: cx.threadId,
      turnId: cx.turnId,
      messages: [
        cx.error({ responseStreamDisconnected: { httpStatusCode: 401 } }, true),
        ...Array.from({ length: 50 }, () =>
          cx.error({ responseStreamDisconnected: { httpStatusCode: 401 } }, true),
        ),
        cx.completed("interrupted"),
      ],
      interruptAt: 51,
    });
    await expect(auth.done).rejects.toMatchObject({ code: "runtime_auth" });
    expect(interrupts(auth.log)).toBe(1);
    await expect((await run([cx.completed("failed", "unauthorized")])).done).rejects.toMatchObject({
      code: "runtime_auth",
    });

    await expect((await run([cx.completed("failed", "internalServerError")])).done).rejects.toMatchObject({
      code: "runtime_error",
    });
    // An interrupt nobody asked for is not "stopped".
    await expect((await run([cx.completed("interrupted")])).done).rejects.toMatchObject({
      code: "runtime_error",
    });
    // The process going away mid-turn.
    await expect(
      (await run({ threadId: cx.threadId, turnId: cx.turnId, messages: [cx.delta("a")], exited: true })).done,
    ).rejects.toMatchObject({ code: "runtime_error" });
  });

  it("an interrupt we asked for ends the turn quietly — also while a tool runs", async () => {
    const { a, log } = adapter({
      long: {
        threadId: cx.threadId,
        turnId: cx.turnId,
        messages: [
          cx.mcp("started", { id: "slow", tool: "echo_time" }),
          ...Array.from({ length: 200 }, (_, i) => cx.delta(`w${i} `)),
          // What 0.165.0 sends when a tool call is interrupted: no item/completed, the turn is "interrupted".
          cx.completed("interrupted"),
        ],
        interruptAt: 201,
      },
    });
    const turn = (await a.start(ctx())).turn({ text: "long", model: "gpt-6.1-sol" });
    const ev: RuntimeEvent[] = [];
    for await (const e of turn.events) {
      ev.push(e);
      if (ev.length === 3) void turn.interrupt();
    }
    expect(interrupts(log)).toBe(1);
    expect(log.requests.find((r) => r.method === "turn/interrupt")!.params).toMatchObject({
      threadId: expect.any(String),
      turnId: expect.any(String),
    });
    expect(ev.length).toBeLessThan(10);
  });
});

describe("Codex adapter (#16): settings it hands to the app-server", () => {
  it("own CODEX_HOME with only our config: features off, our MCP server with only the run's tools, strict loading", async () => {
    const { a, log, root } = adapter({ x: cx.answer("ok") });
    await collect((await a.start(ctx())).turn({ text: "x", model: "gpt-6.1-sol", effort: "low" }).events);
    const home = path.join(root, "conn", "codex-home");
    const toml = fs.readFileSync(path.join(home, "config.toml"), "utf8");
    for (const f of CODEX_DISABLED_FEATURES) expect(toml).toContain(`\n${f} = false\n`);
    expect(toml).toContain("\ncode_mode_host = false\n");
    expect(toml).toContain("\nmulti_agent = false\n");
    expect(toml).not.toContain("mcp_servers"); // per run, on the command line (below)
    expect(toml).toContain('cli_auth_credentials_store = "ephemeral"');
    expect(toml).toContain('approval_policy = "never"');
    expect(toml).toContain("project_doc_max_bytes = 0");
    expect(toml).toContain("include_environment_context = false");
    expect(toml).not.toContain("run-token-abc");
    expect(toml).not.toContain("TESTKEY");
    expect(toml).not.toContain("model_provider"); // the OpenAI API — the test provider is never set here
    // Our catalog: tool mode direct (no code-mode host process), no sub-agents, no apply_patch, only our models.
    const cat = JSON.parse(fs.readFileSync(path.join(home, "agentlee-models.json"), "utf8")) as {
      models: Record<string, unknown>[];
    };
    expect(cat.models.map((m) => m.slug)).toEqual(CODEX_MODELS.map((m) => m.id));
    for (const m of cat.models)
      expect(m).toMatchObject({
        tool_mode: "direct",
        multi_agent_version: "disabled",
        apply_patch_tool_type: null,
        experimental_supported_tools: [],
        supports_search_tool: false,
      });
    // Process: the binary, strict config, stdio, and this run's settings: the model and our MCP server only, with
    // only the run's tools, auto-approved, required. Never the token.
    expect(log.spawns[0]!.args).toEqual([
      "app-server",
      "--strict-config",
      "--listen",
      "stdio://",
      "-c",
      'model="gpt-6.1-sol"',
      "-c",
      'mcp_servers.agentlee={ url = "http://127.0.0.1:45678/mcp", bearer_token_env_var = "AGENTLEE_MCP_TOKEN", default_tools_approval_mode = "approve", enabled_tools = ["echo_time"], required = true }',
    ]);
    expect(JSON.stringify(log.spawns[0]!.args)).not.toContain("run-token-abc");
    // Requests: the key only in account/login/start (over stdin); thread with our instructions; turn with effort.
    const methods = log.requests.map((r) => r.method);
    expect(methods.slice(0, 3)).toEqual(["initialize", "account/login/start", "thread/start"]);
    expect(log.requests[1]!.params).toEqual({ type: "apiKey", apiKey: KEY });
    expect(log.requests[2]!.params).toMatchObject({
      model: "gpt-6.1-sol",
      approvalPolicy: "never",
      sandbox: "read-only",
      baseInstructions: "You are Agent Lee.",
    });
    expect(log.requests.find((r) => r.method === "turn/start")!.params).toMatchObject({
      model: "gpt-6.1-sol",
      effort: "low",
      input: [{ type: "text", text: "x", text_elements: [] }],
    });
  });

  it("environment: only ours, no credential at all, MCP token for bearer_token_env_var, folders inside the connection", async () => {
    const { a, log, root } = adapter({ x: cx.answer("ok") });
    await collect((await a.start(ctx())).turn({ text: "x", model: "gpt-6.1-sol" }).events);
    const env = log.spawns[0]!.env;
    expect(Object.keys(env).sort()).toEqual(
      [...Object.keys(codexEnv({ dir: "/x" })), "AGENTLEE_MCP_TOKEN"].sort(),
    );
    expect(env.AGENTLEE_MCP_TOKEN).toBe("run-token-abc");
    expect(JSON.stringify(env)).not.toContain("TESTKEY");
    for (const k of ["HOME", "TMPDIR", "CODEX_HOME"])
      expect(env[k]!.startsWith(path.join(root, "conn"))).toBe(true);
    expect(env.CODEX_CA_CERTIFICATE).toBe(CA_BUNDLE);
    for (const k of Object.keys(process.env)) if (!(k in env)) expect(env[k]).toBeUndefined();
    // Nothing on disk holds the key.
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of fs.readdirSync(d)) {
        const p = path.join(d, n);
        if (fs.lstatSync(p).isDirectory()) walk(p);
        else if (fs.readFileSync(p).includes("TESTKEY")) hits.push(p);
      }
    };
    walk(root);
    expect(hits).toEqual([]);
  });

  it("the process is spawned sandboxed: its connection folder (+ CA roots) only, loopback MCP + proxy ports only", async () => {
    const { a, log, root } = adapter(
      { x: cx.answer("ok") },
      { egress: { endpoint: async () => ({ port: 41111, url: "http://127.0.0.1:41111" }) } },
    );
    await collect((await a.start(ctx())).turn({ text: "x", model: "gpt-6.1-sol" }).events);
    expect(log.spawns[0]).toMatchObject({
      command: "/nonexistent/codex",
      read: [path.join(root, "conn"), CA_BUNDLE],
      write: [path.join(root, "conn", "codex-home"), path.join(root, "conn", "tmp")],
      network: { loopbackPorts: [45678, 41111] },
      cwd: path.join(root, "conn", "work"),
    });
    expect(log.spawns[0]!.exec ?? []).toEqual([]);
    expect(log.spawns[0]!.trusted ?? []).toEqual([]);
    expect(log.spawns[0]!.env.HTTPS_PROXY).toBe("http://127.0.0.1:41111");
    expect(log.spawns[0]!.env.NO_PROXY).toBe("127.0.0.1,localhost");
  });

  it("without our MCP server: no MCP section, no token, no MCP port", async () => {
    const { a, log, root } = adapter({ x: cx.answer("ok") });
    await collect(
      (await a.start(ctx({ mcp: undefined, tools: [] }))).turn({ text: "x", model: "gpt-6.1-sol" }).events,
    );
    expect(fs.readFileSync(path.join(root, "conn", "codex-home", "config.toml"), "utf8")).not.toContain(
      "mcp_servers",
    );
    expect(log.spawns[0]!.args.join(" ")).not.toContain("mcp_servers");
    expect(log.spawns[0]!.env.AGENTLEE_MCP_TOKEN).toBeUndefined();
    expect(log.spawns[0]!.network).toEqual({ loopbackPorts: [] });
  });

  it("instruction and skill files are removed before every start (a `$name` would pull a SKILL.md into the prompt)", async () => {
    const { a, root } = adapter({ x: cx.answer("ok") });
    const conn = path.join(root, "conn");
    const planted = [
      "codex-home/AGENTS.md",
      "codex-home/AGENTS.override.md",
      "codex-home/skills/x/SKILL.md",
      "codex-home/prompts/x.md",
      "home/.agents/skills/x/SKILL.md",
      "work/AGENTS.md",
      "work/.agents/skills/x/SKILL.md",
      "work/.codex/skills/x/SKILL.md",
    ];
    for (const f of planted) {
      fs.mkdirSync(path.dirname(path.join(conn, f)), { recursive: true });
      fs.writeFileSync(path.join(conn, f), "MARKER");
    }
    // What another session of the same user may be using right now stays.
    for (const f of ["tmp/in-use", "work/in-use", "codex-home/sessions/x.jsonl"]) {
      fs.mkdirSync(path.dirname(path.join(conn, f)), { recursive: true });
      fs.writeFileSync(path.join(conn, f), "x");
    }
    await a.start(ctx());
    for (const f of planted) expect(fs.existsSync(path.join(conn, f))).toBe(false);
    for (const f of ["tmp/in-use", "work/in-use", "codex-home/sessions/x.jsonl"])
      expect(fs.existsSync(path.join(conn, f))).toBe(true);
  });

  it("history goes into a fresh thread's developer instructions only; a resume sends the same base instructions", async () => {
    const { a, log } = adapter({ x: cx.answer("ok"), y: cx.answer("ok") });
    const history = [{ role: "user" as const, parts: [{ type: "text" as const, text: "내 이름은 토마토" }] }];
    const s = await a.start(ctx({ history }));
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await s.close();
    const start = log.requests.find((r) => r.method === "thread/start")!.params;
    expect(start.developerInstructions).toContain("내 이름은 토마토");
    expect(start.baseInstructions).toBe("You are Agent Lee.");
    const s2 = await a.resume(s.externalSessionId, ctx({ history, systemPrompt: "changed later" }));
    await collect(s2.turn({ text: "y", model: "gpt-6.1-sol" }).events);
    const resume = log.requests.find((r) => r.method === "thread/resume")!.params;
    expect(resume.threadId).toBe(s.externalSessionId);
    // The thread keeps its history (no second copy) and the instructions it started with.
    expect(resume.developerInstructions).toBeUndefined();
    expect(resume.baseInstructions).toBe("You are Agent Lee.");
  });

  it("a one-off session's thread is ephemeral, a conversation's own is not (#290)", async () => {
    for (const [over, want] of [
      [{ ephemeral: true }, true],
      [{ ephemeral: false }, false],
      [{}, false], // unset: a session to be resumed
    ] as const) {
      const { a, log } = adapter({ x: cx.answer("ok") });
      const s = await a.start(ctx(over));
      await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
      await s.close();
      expect(log.requests.find((r) => r.method === "thread/start")!.params.ephemeral).toBe(want);
    }
  });

  it("changes the model between turns (turn/start carries it); refuses unknown models and efforts", async () => {
    const { a, log } = adapter({ x: cx.answer("ok"), y: cx.answer("ok") });
    const s = await a.start(ctx());
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await s.setModel("gpt-6-luna");
    await collect(s.turn({ text: "y", model: "gpt-6-luna", effort: "max" }).events);
    const turns = log.requests.filter((r) => r.method === "turn/start").map((r) => r.params);
    expect(turns.map((t) => [t.model, t.effort])).toEqual([
      ["gpt-6.1-sol", "low"], // unset → the model's default, said explicitly (codex would keep the last one)
      ["gpt-6-luna", "max"],
    ]);
    await expect(s.setModel("gpt-x")).rejects.toBeInstanceOf(RuntimeFailure);
    expect(() => s.turn({ text: "y", model: "gpt-6-luna", effort: "ultra" })).toThrow(RuntimeFailure); // luna: ≤ max
    expect(() => s.turn({ text: "y", model: "gpt-6.1-sol", effort: "minimal" })).toThrow(RuntimeFailure);
    await expect(a.start(ctx({ model: "claude-haiku-5-5" }))).rejects.toBeInstanceOf(RuntimeFailure);
    await expect(adapter({}, { noConnection: true }).a.start(ctx())).rejects.toMatchObject({
      code: "no_connection",
    });
  });

  it("resuming a thread the runtime does not have, or without our metadata, is SessionGoneError", async () => {
    const { a, root } = adapter({ x: cx.answer("ok") });
    await expect(a.resume("01a1c86a-c0b6-7ea2-a83e-ebd779e7ca01", ctx())).rejects.toBeInstanceOf(
      SessionGoneError,
    );
    await expect(a.resume("../../etc/passwd", ctx())).rejects.toBeInstanceOf(SessionGoneError);
    const s = await a.start(ctx());
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await s.close();
    fs.rmSync(path.join(root, "conn-meta"), { recursive: true });
    await expect(a.resume(s.externalSessionId, ctx())).rejects.toBeInstanceOf(SessionGoneError);
  });

  it("forget (#54): thread/delete in an app-server with no network and no credential, then the files by name", async () => {
    const { a, log, root } = adapter({ x: cx.answer("ok") });
    const dir = path.join(root, "conn");
    const keep = await a.start(ctx());
    await keep.close();
    const s = await a.start(ctx());
    await collect(s.turn({ text: "x", model: "gpt-6.1-sol" }).events);
    await s.close();
    const home = path.join(dir, "codex-home");
    // A store app-server deleted a row from, without zeroing it (its own SQLite has no secure_delete).
    const store = path.join(home, "state_5.sqlite");
    {
      const db = new Database(store);
      db.pragma("journal_mode = WAL");
      db.exec("create table threads (id text, first_user_message text)");
      db.prepare("insert into threads values (?, ?)").run(s.externalSessionId, "STATE-MARKER-41");
      db.prepare("delete from threads where id = ?").run(s.externalSessionId);
      db.close();
    }
    const disk = () =>
      ["state_5.sqlite", "state_5.sqlite-wal"]
        .filter((n) => fs.existsSync(path.join(home, n)))
        .some((n) => fs.readFileSync(path.join(home, n)).includes("STATE-MARKER-41"));
    expect(disk()).toBe(true);
    // Leftovers by name: an archived copy of the rollout.
    fs.mkdirSync(path.join(home, "archived_sessions"), { recursive: true });
    fs.writeFileSync(path.join(home, "archived_sessions", `rollout-x-${s.externalSessionId}.jsonl`), "{}");
    const spawnsBefore = log.spawns.length;
    await a.forget(s.externalSessionId, dir);
    const spawned = log.spawns.slice(spawnsBefore);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.network).toBe("none");
    expect(JSON.stringify(spawned[0]!.env)).not.toContain("TESTKEY");
    expect(spawned[0]!.write).toEqual([home, path.join(dir, "tmp")]);
    expect(log.requests.slice(-2).map((r) => r.method)).toEqual(["initialize", "thread/delete"]);
    expect(log.requests.at(-1)!.params).toEqual({ threadId: s.externalSessionId });
    const left = fs.readdirSync(home, { recursive: true }).map(String);
    expect(left.filter((n) => n.includes(s.externalSessionId))).toEqual([]);
    expect(left.filter((n) => n.includes(keep.externalSessionId))).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "conn-meta", `${s.externalSessionId}.json`))).toBe(false);
    expect(fs.existsSync(path.join(root, "conn-meta", `${keep.externalSessionId}.json`))).toBe(true);
    expect(disk()).toBe(false);
    // Again (a retried job): app-server no longer knows it — done; a bad id or a missing folder: nothing at all.
    await a.forget(s.externalSessionId, dir);
    await a.forget("../../etc", dir);
    await a.forget(s.externalSessionId, path.join(root, "nowhere"));
    expect(log.spawns.length).toBe(spawnsBefore + 2);
  });

  it("forget (#54) never follows a linked CODEX_HOME", async () => {
    const { a, log, root } = adapter({ x: cx.answer("ok") });
    const outside = tmp();
    fs.writeFileSync(path.join(outside, "rollout-x-0199aaaa-0000-7000-8000-00000000abcd.jsonl"), "keep");
    fs.mkdirSync(path.join(root, "conn"), { recursive: true });
    fs.symlinkSync(outside, path.join(root, "conn", "codex-home"));
    await expect(
      a.forget("0199aaaa-0000-7000-8000-00000000abcd", path.join(root, "conn")),
    ).rejects.toBeInstanceOf(LinkedFolderError);
    expect(log.spawns).toHaveLength(0);
    expect(fs.readdirSync(outside)).toHaveLength(1);
  });

  it("forget (#54, review #124) stops at a linked home, work or tmp: an outside AGENTS.md is never removed", async () => {
    for (const part of ["home", "work", "tmp"]) {
      const { a, log, root } = adapter({ x: cx.answer("ok") });
      const s = await a.start(ctx());
      await s.close();
      const dir = path.join(root, "conn");
      const outside = tmp();
      fs.writeFileSync(path.join(outside, "AGENTS.md"), "OUTSIDE");
      fs.rmSync(path.join(dir, part), { recursive: true, force: true });
      fs.symlinkSync(outside, path.join(dir, part));
      const spawns = log.spawns.length;
      await expect(a.forget(s.externalSessionId, dir), part).rejects.toBeInstanceOf(LinkedFolderError);
      expect(log.spawns.length, part).toBe(spawns);
      expect(fs.readFileSync(path.join(outside, "AGENTS.md"), "utf8"), part).toBe("OUTSIDE");
    }
  });

  it("forget (#54, review #124): only 'no such thread' counts as gone — an internal error is retried, rows kept", async () => {
    const deleteFails = { left: 1 };
    const { a, log, root } = adapter({ x: cx.answer("ok") }, { replay: { deleteFails } });
    const dir = path.join(root, "conn");
    const s = await a.start(ctx());
    await s.close();
    const rollouts = () =>
      fs
        .readdirSync(path.join(dir, "codex-home"), { recursive: true })
        .map(String)
        .filter((n) => n.includes(s.externalSessionId));
    await expect(a.forget(s.externalSessionId, dir)).rejects.toBeInstanceOf(RpcError);
    // Nothing removed by name either: the files stay until app-server has deleted the thread.
    expect(rollouts()).toHaveLength(1);
    expect(fs.existsSync(path.join(root, "conn-meta", `${s.externalSessionId}.json`))).toBe(true);
    await a.forget(s.externalSessionId, dir);
    expect(rollouts()).toEqual([]);
    expect(log.requests.filter((r) => r.method === "thread/delete")).toHaveLength(2);
    expect(threadNotFound(new RpcError("thread/delete", -32600, "no rollout found for thread id x"))).toBe(
      true,
    );
    expect(threadNotFound(new RpcError("thread/delete", -32603, "no rollout found for thread id x"))).toBe(
      false,
    );
    expect(threadNotFound(new RpcError("thread/delete", -32600, "invalid thread id"))).toBe(false);
  });

  it("storedSessions (#54): the threads this folder keeps — rollouts and our notes", async () => {
    const { a, root } = adapter({ x: cx.answer("ok") });
    const s = await a.start(ctx());
    await s.close();
    const dir = path.join(root, "conn");
    fs.writeFileSync(path.join(root, "conn-meta", "0199aaaa-0000-7000-8000-0000000000ff.json"), "{}");
    expect(a.storedSessions(dir).sort()).toEqual(
      [s.externalSessionId, "0199aaaa-0000-7000-8000-0000000000ff"].sort(),
    );
    expect(a.storedSessions(path.join(root, "nowhere"))).toEqual([]);
  });

  it("start (#54 review) refuses a linked connection folder or part: an outside AGENTS.md is never removed", async () => {
    for (const part of ["", "home", "work", "tmp", "codex-home"]) {
      const { a, log, root } = adapter({ x: cx.answer("ok") });
      const dir = path.join(root, "conn");
      const outside = tmp();
      fs.mkdirSync(path.join(outside, "home"), { recursive: true });
      for (const f of ["AGENTS.md", path.join("home", "AGENTS.md")])
        fs.writeFileSync(path.join(outside, f), "OUTSIDE");
      if (part === "") fs.symlinkSync(outside, dir);
      else {
        fs.mkdirSync(dir, { recursive: true });
        fs.symlinkSync(outside, path.join(dir, part));
      }
      await expect(a.start(ctx()), part || "dir").rejects.toBeInstanceOf(LinkedFolderError);
      expect(log.spawns, part).toHaveLength(0);
      expect(fs.readFileSync(path.join(outside, "AGENTS.md"), "utf8")).toBe("OUTSIDE");
      expect(fs.readFileSync(path.join(outside, "home", "AGENTS.md"), "utf8")).toBe("OUTSIDE");
    }
  });

  it("close (#54 review) that gives up waiting says so; exited() settles when the process really has", async () => {
    const { a } = adapter({ x: cx.answer("ok") }, { replay: { exitDelayMs: 3000 } });
    const s = await a.start(ctx());
    const t0 = Date.now();
    await expect(s.close()).rejects.toBeInstanceOf(ExitUnconfirmedError);
    expect(Date.now() - t0).toBeLessThan(2800);
    let exited = false;
    void s.exited!().then(() => (exited = true));
    await new Promise((r) => setTimeout(r, 50));
    expect(exited).toBe(false);
    await s.exited!();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(2900);
    // A process that exits in time: close resolves.
    const quick = await adapter({ x: cx.answer("ok") }).a.start(ctx());
    await expect(quick.close()).resolves.toBeUndefined();
  }, 10_000);

  it("a resume (#470) whose process was never created has no exit to wait for; one that started and failed has", async () => {
    const { a, root } = adapter({ x: cx.answer("ok") });
    const s = await a.start(ctx());
    await s.close();
    const resume = async (spawn: (o: SpawnIsolatedOptions) => CodexChild) => {
      const b = new CodexAdapter({
        connection: () => ({
          id: "c1",
          dir: path.join(root, "conn"),
          auth: { kind: "api_key", apiKey: KEY },
        }),
        spawn,
        bundledCatalog: async () => CATALOG,
        executable: "/nonexistent/codex",
        requestTimeoutMs: 100,
      });
      let exited: (() => Promise<void>) | undefined;
      const sessionStarted = (_id: string, done?: () => Promise<void>) => void (exited = done);
      await expect(b.resume(s.externalSessionId, { ...ctx(), sessionStarted })).rejects.toThrow();
      return exited!();
    };
    await resume(neverCreated);
    expect(startedHere(s.externalSessionId)).toBe(false);
    // It runs, and reports an error (a signal that could not be sent): over only once it has exited.
    const log = newLog();
    const play = replaySpawn({}, log, { initializeGate: new Promise(() => {}), exitDelayMs: 2300 });
    await resume((o) => {
      const child = Object.assign(play(o), { pid: 999_999_999 }); // no such process group
      setImmediate(() => (child as unknown as EventEmitter).emit("error", new Error("kill EPERM")));
      return child;
    });
    expect(log.exits).toBe(1);
  }, 10_000);

  it("closing the session kills the process", async () => {
    const { a, log } = adapter({ x: cx.answer("ok") });
    const s = await a.start(ctx());
    await s.close();
    expect(log.kills).toBe(1);
    expect(() => s.turn({ text: "x", model: "gpt-6.1-sol" })).toThrow();
  });
});

describe("Codex adapter (#16) under the run manager: how runs end", () => {
  /** The adapter behind the default runtime id, so a plain message runs on it. */
  async function runWith(turn: RecordedTurn) {
    const codex = adapter({ 질문: turn }).a;
    const wrapped: RuntimeAdapter = {
      id: "claude-code",
      // The adapter's own connection stub serves every run here; connection choice is tested in connections.test.ts.
      capabilities: () => ({ ...codex.capabilities(), needsConnection: false }),
      start: (c) => codex.start(c),
      resume: (id, c) => codex.resume(id, c),
    };
    const runtimes = new RuntimeRegistry();
    runtimes.register(wrapped);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
      db: createTestDb(),
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
    });
    try {
      const f = await createFamily(app);
      const c = app.conversations!.create(f.users.owner.id);
      const res = await app.inject({
        method: "POST",
        url: `/api/conversations/${c.id}/messages`,
        headers: {
          host: "localhost:3000",
          cookie: f.cookies.owner,
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          "content-type": "application/json",
        },
        payload: { text: "질문" },
      });
      const id = (res.json() as { run: Run }).run.id;
      for (let i = 0; i < 300; i++) {
        const r = app.runs!.get(id)!;
        if (r.endedAt !== null) return r;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error("run did not end");
    } finally {
      await app.close();
    }
  }
  const t = (messages: Record<string, unknown>[]): RecordedTurn => ({
    threadId: cx.threadId,
    turnId: cx.turnId,
    messages,
    interruptAt: messages.length - 1,
  });

  it("done, usage limit, refused credential, foreign tool, other failure", async () => {
    expect(await runWith(cx.answer("네 "))).toMatchObject({ status: "done", errorCode: null });
    expect(
      await runWith(t([cx.error("usageLimitExceeded"), cx.completed("failed", "usageLimitExceeded")])),
    ).toMatchObject({ status: "failed", errorCode: "usage_limit" });
    expect(
      await runWith(
        t([
          cx.error({ responseStreamDisconnected: { httpStatusCode: 401 } }, true),
          cx.completed("interrupted"),
        ]),
      ),
    ).toMatchObject({ status: "failed", errorCode: "runtime_auth" });
    expect(
      await runWith(
        t([cx.mcp("started", { id: "f", server: "gmail", tool: "search" }), cx.completed("interrupted")]),
      ),
    ).toMatchObject({ status: "failed", errorCode: "runtime_policy" });
    expect(await runWith(t([cx.completed("failed", "internalServerError")]))).toMatchObject({
      status: "failed",
      errorCode: "runtime_error",
    });
  });
});

describe("Codex connection from the database (#17)", () => {
  it("the run's API key connection for each member, in a folder per connection and user; nothing else", () => {
    const db = createTestDb();
    const users = new UserStore(db, new AppEvents());
    const store = new ConnectionStore(db, crypto.randomBytes(32), "/data");
    const mom = users.create({ email: "mom@family.test", name: "엄마", role: "member", passwordHash: "x" });
    const son = users.create({ email: "son@family.test", name: "아들", role: "member", passwordHash: "x" });
    const key = `sk-${"k".repeat(30)}`;
    const shared = store.create({
      runtime: "codex",
      authType: "api_key",
      scope: "shared",
      owner: null,
      createdBy: mom.id,
      secret: key,
    });
    const ask = (userId: string, test = false) =>
      codexConnectionFor(store, users, { userId, connectionId: shared.id, connectionTest: test });
    // Untested: only a connection test may use it.
    expect(ask(mom.id)).toBeUndefined();
    expect(ask(mom.id, true)).toMatchObject({ auth: { kind: "api_key", apiKey: key } });
    store.setTestResult(shared.id, "passed", "ok", store.get(shared.id)!.credentialVersion);
    const a = ask(mom.id)!;
    const b = ask(son.id)!;
    expect(a).toMatchObject({ id: shared.id, dir: `/data/runtimes/${shared.id}/${mom.id}` });
    expect(path.relative(a.dir, b.dir).startsWith("..")).toBe(true);
    expect(path.relative(b.dir, a.dir).startsWith("..")).toBe(true);
    expect(codexConnectionFor(store, users, { userId: "nobody", connectionId: shared.id })).toBeUndefined();
    expect(codexConnectionFor(store, users, { userId: mom.id })).toBeUndefined();
    users.deactivate(son.id);
    expect(ask(son.id)).toBeUndefined();
  });
});

describe("recording helper: turns are kept however they end, and replay as recorded", () => {
  it("normal end, interrupt point and process exit are all recorded; the recording replays the same", async () => {
    const source: Recording = {
      ok: cx.answer("one two"),
      cut: {
        threadId: cx.threadId,
        turnId: cx.turnId,
        messages: [
          ...Array.from({ length: 50 }, (_, i) => cx.delta(`w${i} `)),
          cx.delta("tail after interrupt "),
          cx.completed("interrupted"),
        ],
        interruptAt: 50,
      },
      gone: { threadId: cx.threadId, turnId: cx.turnId, messages: [cx.delta("a ")], exited: true },
    };
    const rec: Recording = {};
    const pending: Promise<unknown>[] = [];
    const root = tmp();
    const a = new CodexAdapter({
      connection: () => ({ id: "c", dir: path.join(root, "conn"), auth: { kind: "api_key", apiKey: KEY } }),
      spawn: recordingSpawn(replaySpawn(source, newLog()), rec, pending),
      bundledCatalog: async () => CATALOG,
      executable: "/nonexistent/codex",
    });
    const s1 = await a.start(ctx());
    await collect(s1.turn({ text: "ok", model: "gpt-6.1-sol" }).events);
    await s1.close();
    const s2 = await a.start(ctx());
    const turn = s2.turn({ text: "cut", model: "gpt-6.1-sol" });
    let n = 0;
    for await (const e of turn.events) if (e.type === "text_delta" && ++n === 3) void turn.interrupt();
    await s2.close();
    const s3 = await a.start(ctx());
    await expect(collect(s3.turn({ text: "gone", model: "gpt-6.1-sol" }).events)).rejects.toMatchObject({
      code: "runtime_error",
    });
    await Promise.all(pending);
    const ok = rec.ok as RecordedTurn;
    expect(ok.messages.at(-1)).toMatchObject({ method: "turn/completed" });
    expect(ok.threadId).toBeTruthy();
    expect(ok.turnId).toBeTruthy();
    const cut = rec.cut as RecordedTurn;
    expect(cut.interruptAt).toBeGreaterThan(0);
    expect(cut.interruptAt).toBeLessThan(10);
    expect(JSON.stringify(cut.messages)).toContain("tail after interrupt"); // the real tail, not an invented one
    expect(cut.messages.at(-1)).toMatchObject({ method: "turn/completed" });
    expect((rec.gone as RecordedTurn).exited).toBe(true);
    // Replaying the recording behaves the same.
    const again = adapter(rec).a;
    const t2 = (await again.start(ctx())).turn({ text: "cut", model: "gpt-6.1-sol" });
    let m = 0;
    const ev: RuntimeEvent[] = [];
    for await (const e of t2.events) {
      ev.push(e);
      if (e.type === "text_delta" && ++m === 2) void t2.interrupt();
    }
    expect(ev.length).toBeLessThan(15);
    expect(ev).toContainEqual({ type: "text_delta", text: "tail after interrupt " });
  });

  it("a turn recorded without an interrupt refuses to be interrupted in replay (no invented endings)", async () => {
    const { a, log } = adapter({ x: cx.answer("a b c d e f g h i j k l m n o p") });
    const t = (await a.start(ctx())).turn({ text: "x", model: "gpt-6.1-sol" });
    await expect(
      (async () => {
        for await (const e of t.events) if (e.type === "text_delta") void t.interrupt();
      })(),
    ).resolves.toBeUndefined(); // our interrupt: the process ending then is not a failure…
    expect(log.errors).toEqual(["replay: this recording was not interrupted"]); // …but the replay says why
  });
});

// --- The real binary under the real sandbox (macOS) --------------------------------------------------------
const realBin = isMac ? codexBinary() : undefined;
/**
 * Tests that reach OpenAI's real services run only when asked for (`CODEX_ONLINE=1`) — the default suite never
 * touches the network — and when the host is reachable.
 */
const online =
  process.env.CODEX_ONLINE === "1" &&
  !!realBin &&
  spawnSync("/usr/bin/nc", ["-z", "-G", "3", "api.openai.com", "443"]).status === 0;

describe.skipIf(!realBin)("Codex adapter (#16): the pinned binary in the sandbox (macOS)", () => {
  it("is the pinned 0.165.0 and its shipped catalog agrees with our model table", async () => {
    const home = tmp();
    const v = await runIsolated({
      command: realBin!,
      args: ["--version"],
      cwd: home,
      env: { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: home },
      read: [home],
      write: [home],
      timeoutMs: 10_000,
      maxOutputBytes: 10_000,
    });
    expect(v.stdout.trim()).toBe("codex-cli 0.165.0");
    const r = await runIsolated({
      command: realBin!,
      args: ["debug", "models", "--bundled"],
      cwd: home,
      env: { PATH: "/usr/bin:/bin", HOME: home, CODEX_HOME: home },
      read: [home],
      write: [home],
      network: "none",
      timeoutMs: 20_000,
      maxOutputBytes: 8 * 1024 * 1024,
    });
    const cat = JSON.parse(r.stdout) as {
      models: {
        slug: string;
        supported_reasoning_levels: { effort: string }[];
        default_reasoning_level: string;
      }[];
    };
    for (const m of CODEX_MODELS) {
      const c = cat.models.find((x) => x.slug === m.id)!;
      expect(c).toBeDefined();
      expect(c.supported_reasoning_levels.map((l) => l.effort)).toEqual(m.efforts);
      expect(c.default_reasoning_level).toBe(m.defaultEffort);
      // The fields our catalog overrides exist under these names in this version.
      for (const k of [
        "tool_mode",
        "multi_agent_version",
        "apply_patch_tool_type",
        "experimental_supported_tools",
        "supports_search_tool",
      ])
        expect(Object.keys(c)).toContain(k);
    }
  }, 30_000);

  it("the notification table matches the protocol bindings the pinned binary generates", async () => {
    const out = tmp();
    const r = await runIsolated({
      command: realBin!,
      args: ["app-server", "generate-ts", "--out", out],
      cwd: out,
      env: { PATH: "/usr/bin:/bin", HOME: out, CODEX_HOME: out },
      read: [out],
      write: [out],
      network: "none",
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024,
    });
    expect(r.code).toBe(0);
    const union = fs.readFileSync(path.join(out, "ServerNotification.ts"), "utf8");
    const entries = [...union.matchAll(/"method": "([^"]+)", "params": (\w+)/g)].map(
      (m): [string, string] => [m[1]!, m[2]!],
    );
    expect(entries.length).toBeGreaterThan(50);
    const derived: Record<string, string> = {};
    for (const [method, type] of entries) {
      const file = [path.join(out, "v2", `${type}.ts`), path.join(out, `${type}.ts`)].find((f) =>
        fs.existsSync(f),
      )!;
      const body = fs
        .readFileSync(file, "utf8")
        .split("\n")
        .filter((l) => !l.startsWith("//") && !l.startsWith("import"))
        .join(" ");
      derived[method] = /threadId: string \| null/.test(body)
        ? "threadOrGlobal"
        : /threadId: string/.test(body)
          ? "thread"
          : /\bthread: Thread\b/.test(body)
            ? "threadObject"
            : "global";
    }
    // On a mismatch, this is the table to put in src/runtime/codex-protocol.ts.
    expect(CODEX_NOTIFICATION_SCOPE).toEqual(derived);
  }, 60_000);

  it("the login protocol #18 relies on is in the pinned bindings", async () => {
    const out = tmp();
    const r = await runIsolated({
      command: realBin!,
      args: ["app-server", "generate-ts", "--out", out],
      cwd: out,
      env: { PATH: "/usr/bin:/bin", HOME: out, CODEX_HOME: out },
      read: [out],
      write: [out],
      network: "none",
      timeoutMs: 30_000,
      maxOutputBytes: 1024 * 1024,
    });
    expect(r.code).toBe(0);
    const read = (f: string) => fs.readFileSync(path.join(out, f), "utf8");
    expect(read("v2/LoginAccountParams.ts")).toMatch(/"type": "chatgptDeviceCode"/);
    expect(read("v2/LoginAccountParams.ts")).toMatch(
      /"type": "chatgptAuthTokens",[\s\S]*accessToken: string/,
    );
    expect(read("v2/LoginAccountResponse.ts")).toMatch(/verificationUrl: string[\s\S]*userCode: string/);
    expect(read("v2/AccountLoginCompletedNotification.ts")).toMatch(
      /loginId: string \| null, success: boolean/,
    );
    expect(read("ServerRequest.ts")).toContain('"method": "account/chatgptAuthTokens/refresh"');
    expect(read("v2/ChatgptAuthTokensRefreshResponse.ts")).toMatch(
      /accessToken: string, chatgptAccountId: string/,
    );
    expect(read("v2/CliAuthCredentialsStoreMode.ts")).toMatch(/"file"[\s\S]*"ephemeral"/);
  }, 60_000);

  it("chatgptAuthTokens needs the experimental API and is taken offline, in memory only (#18)", async () => {
    const dir = tmp();
    const p = {
      codexHome: path.join(dir, "codex-home"),
      work: path.join(dir, "work"),
      tmp: path.join(dir, "tmp"),
    };
    for (const d of Object.values(p)) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(p.codexHome, "config.toml"), codexConfigToml({}));
    const token = `e30.e30.CHATGPTMARKER${"x".repeat(20)}`;
    const attempt = async (experimentalApi: boolean) => {
      const child = spawnIsolated({
        command: realBin!,
        args: ["app-server", "--strict-config", "--listen", "stdio://"],
        cwd: p.work,
        env: codexEnv({ dir }),
        read: [dir, CA_BUNDLE],
        write: [p.codexHome, p.tmp],
        network: { loopbackPorts: [] },
        maxRssBytes: 2 * 1024 ** 3,
        onStderr: () => {},
      });
      let buf = "";
      const answers = new Map<number, (m: Record<string, unknown>) => void>();
      child.stdout.on("data", (d: Buffer) => {
        buf += d.toString();
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, i)) as { id?: number; method?: string };
          buf = buf.slice(i + 1);
          if (m.id !== undefined && !m.method) answers.get(m.id)?.(m);
        }
      });
      const req = (id: number, method: string, params: object) =>
        new Promise<Record<string, unknown>>((res) => {
          answers.set(id, res);
          child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
        });
      await req(1, "initialize", {
        clientInfo: { name: "agentlee", title: null, version: "0.1.0" },
        capabilities: { experimentalApi, requestAttestation: false },
      });
      child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
      const r = await req(2, "account/login/start", {
        type: "chatgptAuthTokens",
        accessToken: token,
        chatgptAccountId: "acct-test",
        chatgptPlanType: null,
      });
      child.kill("SIGKILL");
      await new Promise((res) => child.once("exit", res));
      return r;
    };
    expect((await attempt(false)).error).toBeTruthy();
    expect((await attempt(true)).result).toEqual({ type: "chatgptAuthTokens" });
    expect(fs.existsSync(path.join(p.codexHome, "auth.json"))).toBe(false);
    const leaked: string[] = [];
    const walk = (d: string) => {
      for (const n of fs.readdirSync(d)) {
        const f = path.join(d, n);
        if (fs.lstatSync(f).isDirectory()) walk(f);
        else if (fs.readFileSync(f).includes("CHATGPTMARKER")) leaked.push(f);
      }
    };
    walk(dir);
    expect(leaked).toEqual([]);
  }, 60_000);

  it.skipIf(!online)(
    "the device-code login against the real service: OpenAI's page and a code, through auth.openai.com only; a cancel leaves nothing (#18)",
    async () => {
      const root = tmp();
      const hosts: string[] = [];
      const egress = new EgressService({
        allow: CODEX_LOGIN_EGRESS_HOSTS,
        lookup: async (h) => {
          hosts.push(h);
          return (await dns.lookup(h, { all: true })).map((a) => a.address);
        },
      });
      try {
        const login = await new CodexDeviceLogin({ egress }).start(path.join(root, "login"));
        expect(login.verificationUrl).toBe("https://auth.openai.com/codex/device");
        expect(login.userCode).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4,6}$/);
        login.cancel();
        await expect(login.result).rejects.toMatchObject({ code: "cancelled" });
      } finally {
        await egress.close();
      }
      expect([...new Set(hosts)]).toEqual(["auth.openai.com"]);
      expect(fs.existsSync(path.join(root, "login"))).toBe(false);
    },
    60_000,
  );

  it.skipIf(!online)(
    "why the login process may reach chatgpt.com: with a ChatGPT login in place, app-server itself checks the workspace there (#18)",
    async () => {
      const dir = tmp();
      const p = {
        codexHome: path.join(dir, "codex-home"),
        work: path.join(dir, "work"),
        tmp: path.join(dir, "tmp"),
      };
      for (const d of Object.values(p)) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(p.codexHome, "config.toml"), codexConfigToml({}));
      const hosts: string[] = [];
      // Every host is let through here, to see which ones it uses.
      const egress = new EgressService({
        allow: ["auth.openai.com", "chatgpt.com", "api.openai.com", "ab.chatgpt.com"],
        lookup: async (h) => {
          hosts.push(h);
          return (await dns.lookup(h, { all: true })).map((a) => a.address);
        },
      });
      const proxy = await egress.endpoint();
      const child = spawnIsolated({
        command: realBin!,
        args: ["app-server", "--strict-config", "--listen", "stdio://"],
        cwd: p.work,
        env: { ...codexEnv({ dir }), HTTPS_PROXY: proxy.url, NO_PROXY: "127.0.0.1,localhost" },
        read: [dir, CA_BUNDLE],
        write: [p.codexHome, p.tmp],
        network: { loopbackPorts: [proxy.port] },
        maxRssBytes: 2 * 1024 ** 3,
        onStderr: () => {},
      });
      let buf = "";
      const answers = new Map<number, (m: Record<string, unknown>) => void>();
      const notes: string[] = [];
      child.stdout.on("data", (d: Buffer) => {
        buf += d.toString();
        let i: number;
        while ((i = buf.indexOf("\n")) >= 0) {
          const m = JSON.parse(buf.slice(0, i)) as { id?: number; method?: string };
          buf = buf.slice(i + 1);
          if (m.id !== undefined && m.method)
            child.stdin.write(JSON.stringify({ id: m.id, error: { code: -32000, message: "no" } }) + "\n");
          else if (m.id !== undefined) answers.get(m.id)?.(m);
          else if (m.method) notes.push(m.method);
        }
      });
      const req = (id: number, method: string, params: object) =>
        new Promise<Record<string, unknown>>((res) => {
          answers.set(id, res);
          child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
        });
      try {
        await req(1, "initialize", {
          clientInfo: { name: "agentlee", title: null, version: "0.1.0" },
          capabilities: { experimentalApi: true, requestAttestation: false },
        });
        child.stdin.write(JSON.stringify({ method: "initialized", params: {} }) + "\n");
        await req(2, "account/login/start", {
          type: "chatgptAuthTokens",
          accessToken: `e30.e30.FAKE${"x".repeat(20)}`,
          chatgptAccountId: "acct-test",
          chatgptPlanType: null,
        });
        // No request of ours touches the network yet: the check runs on its own, then the login is reported.
        for (let i = 0; i < 100 && !notes.includes("account/login/completed"); i++)
          await new Promise((r) => setTimeout(r, 100));
        expect(notes).toContain("account/login/completed");
        expect([...new Set(hosts)]).toEqual(["chatgpt.com"]);
      } finally {
        child.kill("SIGKILL");
        await egress.close();
      }
    },
    60_000,
  );

  /** The real binary, sandboxed, against a local fake Responses API and our real MCP server. */
  async function realRun(
    script: Parameters<typeof startFakeResponses>[0],
    o: { tools?: string[]; slowSkillMs?: number; now?: () => Date } = {},
  ) {
    const root = tmp();
    const tokens = new McpTokens();
    const mcp = new McpService(
      tokens,
      { byId: () => ({ name: "엄마", active: true }) as never },
      o.slowSkillMs
        ? {
            runSkill: async () => {
              await new Promise((r) => setTimeout(r, o.slowSkillMs));
              return { ok: true, output: { slow: true } };
            },
          }
        : o.now
          ? { now: o.now }
          : {},
    );
    const { url } = await mcp.endpoint();
    const fake = await startFakeResponses(script);
    const spawns: SpawnIsolatedOptions[] = [];
    const a = new CodexAdapter({
      connection: () => ({ id: "t", dir: path.join(root, "conn"), auth: { kind: "api_key", apiKey: KEY } }),
      provider: { baseUrl: fake.baseUrl },
      spawn: (s) => {
        spawns.push(s);
        return spawnIsolated(s);
      },
    });
    const token = tokens.issue({ userId: "u-mom", conversationId: "c-1", runId: "r-1" });
    const c = ctx({ tools: o.tools ?? ["echo_time"], mcp: { url, token } });
    return {
      a,
      c,
      fake,
      root,
      token,
      spawns,
      close: async () => {
        await fake.close();
        await mcp.close();
      },
    };
  }

  it("runs without forking: offers only our tools, calls our MCP server, streams text, reports usage", async () => {
    const r = await realRun((n) =>
      n === 0
        ? sse.call("echo_time", {}, "mcp__agentlee")
        : sse.text("지금은 아홉 시예요.", { reasoning: "생각" }),
    );
    try {
      const s = await r.a.start(r.c);
      const ev = await collect(s.turn({ text: "몇 시야?", model: "gpt-6.1-sol", effort: "low" }).events);
      await s.close();
      // Exactly the MCP resource helpers and the run's tool — no exec, shell, apply_patch, sub-agents, skills.
      for (const body of r.fake.requests)
        expect(offeredTools(body)).toEqual(
          [...CODEX_BUILTIN_TOOLS.map((t) => `functions.${t}`), "mcp__agentlee.echo_time"].sort(),
        );
      expect(ev).toContainEqual({
        type: "tool_start",
        callId: expect.any(String),
        name: "echo_time",
        input: {},
      });
      const end = ev.find((e) => e.type === "tool_end") as { output: { userName?: string } };
      expect(end.output.userName).toBe("엄마");
      expect(
        ev
          .filter((e) => e.type === "text_delta")
          .map((e) => (e as { text: string }).text)
          .join(""),
      ).toBe("지금은 아홉 시예요.");
      expect(ev).toContainEqual({ type: "reasoning_delta", text: "생각" });
      expect(ev.find((e) => e.type === "usage")).toEqual({
        type: "usage",
        inputTokens: 200,
        outputTokens: 14,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
      });
      // What the model saw: our instructions; none of codex's own, no environment details.
      const prompt = promptText(r.fake.requests[0]!);
      expect(prompt).toContain("You are Agent Lee.");
      expect(prompt).not.toContain("You are Codex");
      expect(prompt).not.toContain("environment_context");
      expect(prompt).not.toContain("skills_instructions");
      // Neither the key nor the run's MCP token is on disk.
      const hits: string[] = [];
      const walk = (d: string) => {
        for (const n of fs.readdirSync(d)) {
          const p = path.join(d, n);
          const st = fs.lstatSync(p);
          if (st.isDirectory()) walk(p);
          else if (
            st.isFile() &&
            (fs.readFileSync(p).includes("TESTKEY") || fs.readFileSync(p).includes(r.token))
          )
            hits.push(p);
        }
      };
      walk(r.root);
      expect(hits).toEqual([]);
    } finally {
      await r.close();
    }
  }, 60_000);

  it("a call over 1 MB is not run, the model is told why, and its next call works (#569 C6)", async () => {
    let ran = 0;
    const r = await realRun(
      (n) =>
        n === 0
          ? sse.call("echo_time", { pad: "가".repeat(480_000) }, "mcp__agentlee")
          : n === 1
            ? sse.call("echo_time", {}, "mcp__agentlee")
            : sse.text("done"),
      { now: () => (ran++, new Date()) },
    );
    try {
      const s = await r.a.start(r.c);
      const ev = await collect(s.turn({ text: "x", model: "gpt-6.1-sol", effort: "low" }).events);
      await s.close();
      const ends = ev.filter((e) => e.type === "tool_end");
      expect(ends).toHaveLength(2);
      expect(ends[0]).toMatchObject({ isError: true });
      expect(ends[1]).toMatchObject({ output: { userName: "엄마" } });
      expect(ran).toBe(1);
      // The hint to its last word, as the request after the call has it.
      const { input } = r.fake.requests[1] as { input: { type: string; output?: unknown }[] };
      const told = input.filter((i) => i.type === "function_call_output");
      expect(told).toHaveLength(1);
      const { output } = told[0]!;
      const text =
        typeof output === "string" ? output : (output as { text: string }[]).map((b) => b.text).join("");
      expect(text).toContain(JSON.stringify(CALL_TOO_LARGE));
    } finally {
      await r.close();
    }
  }, 60_000);

  it("forget (#54): the thread leaves CODEX_HOME — rollout, state and history — and nothing it said stays on disk", async () => {
    const r = await realRun(() => sse.text("삭제될 답 FORGET-REPLY-7c1"));
    try {
      const keep = await r.a.start(r.c);
      await collect(keep.turn({ text: "남을 질문 KEEP-PROMPT-2b9", model: "gpt-6.1-sol" }).events);
      await keep.close();
      const s = await r.a.start(r.c);
      await collect(s.turn({ text: "지울 질문 FORGET-PROMPT-5e4", model: "gpt-6.1-sol" }).events);
      await s.close();
      const dir = path.join(r.root, "conn");
      const hits = (marker: string) => {
        const out: string[] = [];
        const walk = (d: string) => {
          for (const n of fs.readdirSync(d)) {
            const p = path.join(d, n);
            const st = fs.lstatSync(p);
            if (st.isDirectory()) walk(p);
            else if (st.isFile() && fs.readFileSync(p).includes(marker)) out.push(path.relative(r.root, p));
          }
        };
        walk(r.root);
        return out;
      };
      expect(hits("FORGET-PROMPT-5e4").length).toBeGreaterThan(0);
      await r.a.forget(s.externalSessionId, dir);
      expect(hits("FORGET-PROMPT-5e4")).toEqual([]);
      expect(hits("FORGET-REPLY-7c1").filter((h) => h.includes(s.externalSessionId))).toEqual([]);
      expect(hits(s.externalSessionId)).toEqual([]);
      // The other thread of the folder is untouched and still resumes.
      expect(hits("KEEP-PROMPT-2b9").length).toBeGreaterThan(0);
      const again = await r.a.resume(keep.externalSessionId, r.c);
      await again.close();
      await expect(r.a.resume(s.externalSessionId, r.c)).rejects.toThrow(SessionGoneError);
      // Forgetting it again (a retried job) is done at once.
      await r.a.forget(s.externalSessionId, dir);
      // The deleting app-server ran with no network at all.
      expect(r.spawns.filter((sp) => sp.network === "none")).toHaveLength(2);
    } finally {
      await r.close();
    }
  }, 90_000);

  it("a prompt with @file, $skill, /command or !shell reaches the model as plain text, nothing expanded", async () => {
    const r = await realRun(() => sse.text("ok"));
    try {
      const conn = path.join(r.root, "conn");
      // Inside its own folder, so the OS sandbox would allow reading: only codex's settings stop it. The skill
      // is planted before the start (the start removes it — nothing can write it there afterwards).
      fs.mkdirSync(conn, { recursive: true });
      fs.writeFileSync(path.join(conn, "other.txt"), "OTHER-MARKER");
      for (const d of [
        "work/.agents/skills/planted",
        "home/.agents/skills/planted",
        "codex-home/skills/planted",
      ]) {
        fs.mkdirSync(path.join(conn, d), { recursive: true });
        fs.writeFileSync(
          path.join(conn, d, "SKILL.md"),
          "---\nname: planted\ndescription: x\n---\nSKILL-MARKER\n",
        );
      }
      const s = await r.a.start(r.c);
      const text = "@../other.txt @other.txt $planted /init !cat ../other.txt";
      await collect(s.turn({ text, model: "gpt-6.1-sol" }).events);
      await s.close();
      for (const body of r.fake.requests) {
        const p = promptText(body);
        expect(p).not.toContain("OTHER-MARKER");
        expect(p).not.toContain("SKILL-MARKER");
        expect(p).not.toContain("<skill>");
      }
      expect(promptText(r.fake.requests[0]!)).toContain(JSON.stringify(text).slice(1, -1));
    } finally {
      await r.close();
    }
  }, 60_000);

  it("resumes a thread in a new process: history once, same instructions, earlier turns kept", async () => {
    const r = await realRun(() => sse.text("OK"));
    try {
      const history = [{ role: "user" as const, parts: [{ type: "text" as const, text: "HISTORY-MARKER" }] }];
      const s = await r.a.start({ ...r.c, history });
      await collect(s.turn({ text: "FIRST-TURN", model: "gpt-6.1-sol" }).events);
      await s.close();
      const s2 = await r.a.resume(s.externalSessionId, { ...r.c, history });
      expect(s2.externalSessionId).toBe(s.externalSessionId);
      await collect(s2.turn({ text: "SECOND-TURN", model: "gpt-6-luna" }).events);
      await s2.close();
      const last = r.fake.requests.at(-1)!;
      const p = promptText(last);
      expect(p.split("HISTORY-MARKER").length - 1).toBe(1);
      expect(p.split("You are Agent Lee.").length - 1).toBe(1);
      expect(p).toContain("FIRST-TURN");
      expect(last.model).toBe("gpt-6-luna");
      await expect(r.a.resume("01a1c86a-c0b6-7ea2-a83e-ebd779e7ca02", r.c)).rejects.toBeInstanceOf(
        SessionGoneError,
      );
    } finally {
      await r.close();
    }
  }, 60_000);

  it("two sessions of the same user at once (two conversations) both run, each with its own tools", async () => {
    const r = await realRun(() => sse.text("OK"), { tools: ["echo_time", "skill_selftest"] });
    try {
      const [s1, s2] = await Promise.all([
        r.a.start({ ...r.c, tools: ["echo_time"] }),
        r.a.start({ ...r.c, tools: ["skill_selftest"] }),
      ]);
      const [e1, e2] = await Promise.all([
        collect(s1.turn({ text: "one", model: "gpt-6.1-sol" }).events),
        collect(s2.turn({ text: "two", model: "gpt-6.1-sol" }).events),
      ]);
      expect(e1.some((e) => e.type === "text_delta")).toBe(true);
      expect(e2.some((e) => e.type === "text_delta")).toBe(true);
      const toolsOf = (word: string) =>
        offeredTools(r.fake.requests.find((b) => promptText(b).includes(`"${word}"`))!).filter((t) =>
          t.startsWith("mcp__"),
        );
      expect(toolsOf("one")).toEqual(["mcp__agentlee.echo_time"]);
      expect(toolsOf("two")).toEqual(["mcp__agentlee.skill_selftest"]);
      await Promise.all([s1.close(), s2.close()]);
    } finally {
      await r.close();
    }
  }, 60_000);

  it("an interrupt while our tool runs stops the turn promptly", async () => {
    const r = await realRun(
      (n) => (n === 0 ? sse.call("skill_selftest", { text: "a" }, "mcp__agentlee") : sse.text("after")),
      { tools: ["echo_time", "skill_selftest"], slowSkillMs: 20_000 },
    );
    try {
      const s = await r.a.start(r.c);
      const turn = s.turn({ text: "slow", model: "gpt-6.1-sol" });
      let at = 0;
      const ev: RuntimeEvent[] = [];
      for await (const e of turn.events) {
        ev.push(e);
        if (e.type === "tool_start") {
          at = Date.now();
          void turn.interrupt();
        }
      }
      expect(at).toBeGreaterThan(0);
      expect(Date.now() - at).toBeLessThan(3000);
      expect(ev.some((e) => e.type === "text_delta")).toBe(false);
      await s.close();
    } finally {
      await r.close();
    }
  }, 60_000);

  it.skipIf(!online)(
    "reaches the API only through the egress proxy; a bad key fails at once as runtime_auth; the key is never written",
    async () => {
      const root = tmp();
      const connects: string[] = [];
      const egress = new EgressService({
        allow: CODEX_EGRESS_HOSTS,
        connect: (ip, port) => {
          connects.push(`${ip}:${port}`);
          return net.connect({ host: ip, port });
        },
      });
      const a = new CodexAdapter({
        connection: () => ({ id: "t", dir: path.join(root, "conn"), auth: { kind: "api_key", apiKey: KEY } }),
        egress,
      });
      try {
        const s = await a.start(ctx({ mcp: undefined, tools: [] }));
        const t0 = Date.now();
        await expect(collect(s.turn({ text: "hi", model: "gpt-6.1-sol" }).events)).rejects.toMatchObject({
          code: "runtime_auth",
        });
        expect(Date.now() - t0).toBeLessThan(15_000); // not the binary's ~40 s of retries
        await s.close();
      } finally {
        await egress.close();
      }
      expect(connects.length).toBeGreaterThan(0); // the API was reached — through the proxy
      const hits: string[] = [];
      const walk = (d: string) => {
        for (const n of fs.readdirSync(d)) {
          const p = path.join(d, n);
          const st = fs.lstatSync(p);
          if (st.isDirectory()) walk(p);
          else if (st.isFile() && fs.readFileSync(p).includes("TESTKEY")) hits.push(p);
        }
      };
      walk(root);
      expect(fs.existsSync(path.join(root, "conn", "codex-home", "sessions"))).toBe(true); // it did run
      expect(fs.existsSync(path.join(root, "conn", "codex-home", "auth.json"))).toBe(false);
      expect(hits).toEqual([]);
    },
    60_000,
  );

  it("its sandbox: the real home, another family member's folder, its own work/home folders (writing) and child processes are out of reach", async () => {
    const { a, log, root } = adapter({ x: cx.answer("ok") });
    await collect((await a.start(ctx())).turn({ text: "x", model: "gpt-6.1-sol" }).events);
    const policy = { ...log.spawns[0]!, command: process.execPath };
    const fakeHome = path.join(root, "real-home");
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".codex", "auth.json"), "HOME-MARKER");
    const other = path.join(root, "other-user");
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, "x"), "OTHER-MARKER");
    const probe = async (code: string) =>
      (
        await runIsolated({
          ...policy,
          args: ["-e", code],
          cwd: path.join(root, "conn"),
          timeoutMs: 8000,
          maxOutputBytes: 10_000,
        })
      ).stdout;
    for (const f of [path.join(fakeHome, ".codex", "auth.json"), path.join(other, "x")])
      expect(
        await probe(
          `try{process.stdout.write(require("fs").readFileSync(${JSON.stringify(f)},"utf8"))}catch(e){process.stdout.write("ERR "+e.code)}`,
        ),
      ).toMatch(/^ERR/);
    expect(
      await probe(
        `try{const c=require("child_process").spawn("/bin/echo",["x"]);c.on("error",e=>process.stdout.write("ERR "+e.code));c.on("spawn",()=>process.stdout.write("SPAWNED"))}catch(e){process.stdout.write("ERR "+e.code)}`,
      ),
    ).toMatch(/^ERR/);
    // It cannot plant instruction or skill files where codex would look for them.
    for (const d of ["work", "home"])
      expect(
        await probe(
          `try{require("fs").writeFileSync(${JSON.stringify(path.join(root, "conn", d, "AGENTS.md"))},"x");process.stdout.write("WROTE")}catch(e){process.stdout.write("ERR "+e.code)}`,
        ),
      ).toMatch(/^ERR/);
    fs.writeFileSync(path.join(root, "conn", "own.txt"), "OWN");
    expect(
      await probe(
        `process.stdout.write(require("fs").readFileSync(${JSON.stringify(path.join(root, "conn", "own.txt"))},"utf8"))`,
      ),
    ).toBe("OWN");
  });
});

// Recorded with the real runtime and our MCP server (test/record-codex.ts); absent until recorded once.
const toolsFixture = path.join(import.meta.dirname, "fixtures", "codex-tools.json");
describe.skipIf(!fs.existsSync(toolsFixture))(
  "Codex adapter (#16): our MCP tools through the recorded runtime",
  () => {
    it("echo_time and the verification skill come out as common tool events", async () => {
      const f = JSON.parse(fs.readFileSync(toolsFixture, "utf8")) as { prompt: string; recording: Recording };
      const { a } = adapter(f.recording);
      const ev = await collect(
        (await a.start(ctx({ tools: ["echo_time", "skill_selftest"] }))).turn({
          text: f.prompt,
          model: "gpt-6-luna",
        }).events,
      );
      const starts = ev.filter((e) => e.type === "tool_start").map((e) => (e as { name: string }).name);
      expect(starts).toEqual(expect.arrayContaining(["echo_time", "skill_selftest"]));
      const ends = ev.filter((e) => e.type === "tool_end");
      expect(ends.length).toBe(starts.length);
      expect(ends.some((e) => JSON.stringify(e).includes("userName"))).toBe(true);
      expect(ends.some((e) => JSON.stringify(e).includes("sha256"))).toBe(true);
    });
  },
);

describe("Codex adapter: a cancel while the session opens (#17 review round 2)", () => {
  it("kills the process, sends nothing more, and leaves the folder alone once start() has failed", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { a, log, root } = adapter({}, { replay: { initializeGate: gate } });
    const abort = new AbortController();
    const starting = a.start(ctx({ signal: abort.signal }));
    for (let i = 0; i < 200 && !log.requests.length; i++) await new Promise((r) => setTimeout(r, 5));
    expect(log.requests.map((r) => r.method)).toEqual(["initialize"]);
    abort.abort();
    await expect(starting).rejects.toThrow();
    expect(log.kills).toBeGreaterThanOrEqual(1);
    expect(log.exits).toBe(1); // start() failed only after the process was gone
    // What a disconnect does next: remove the folder. Releasing the slow reply must not bring anything back.
    fs.rmSync(path.join(root, "conn"), { recursive: true, force: true });
    release();
    await new Promise((r) => setTimeout(r, 50));
    expect(log.requests.map((r) => r.method)).toEqual(["initialize"]);
    expect(fs.existsSync(path.join(root, "conn"))).toBe(false);
  });

  it("close() returns only after the app-server has exited", async () => {
    const { a, log } = adapter({});
    const s = await a.start(ctx());
    expect(log.exits).toBe(0);
    await s.close();
    expect(log.kills).toBeGreaterThanOrEqual(1);
    expect(log.exits).toBe(1);
  });

  it("an aborted signal before the start creates nothing at all", async () => {
    const { a, log, root } = adapter({});
    const abort = new AbortController();
    abort.abort();
    await expect(a.start(ctx({ signal: abort.signal }))).rejects.toThrow();
    expect(log.spawns).toEqual([]);
    expect(fs.existsSync(path.join(root, "conn"))).toBe(false);
  });
});

describe("Codex adapter: disconnecting while a normal run opens its session (#17 review round 3)", () => {
  it("the run's app-server is killed before the folder goes; nothing runs on afterwards", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const log = newLog();
    let store: ConnectionStore | undefined;
    let users: UserStore | undefined;
    const codex = new CodexAdapter({
      connection: (c) => codexConnectionFor(store!, users!, c),
      spawn: replaySpawn({}, log, { initializeGate: gate }),
      bundledCatalog: async () => CATALOG,
      executable: "/nonexistent/codex",
    });
    const runtimes = new RuntimeRegistry();
    runtimes.register(codex);
    const dataDir = tmp();
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db: createTestDb(),
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      notifications: { sender: async () => {} },
    });
    try {
      store = app.connections!.store;
      users = app.users!;
      const f = await createFamily(app);
      const c = store.create({
        runtime: "codex",
        authType: "api_key",
        scope: "personal",
        owner: f.users.owner,
        createdBy: f.users.owner.id,
        secret: KEY,
      });
      store.setTestResult(c.id, "passed", "ok", c.credentialVersion);
      const conv = app.conversations!.create(f.users.owner.id);
      const headers = {
        host: "localhost:3000",
        cookie: f.cookies.owner,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        "content-type": "application/json",
      };
      const sent = await app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/messages`,
        headers,
        payload: { text: "질문", runtime: "codex" },
      });
      expect(sent.statusCode).toBe(201);
      const runId = (sent.json() as { run: Run }).run.id;
      for (let i = 0; i < 400 && !log.requests.length; i++) await new Promise((r) => setTimeout(r, 5));
      expect(log.requests.map((r) => r.method)).toEqual(["initialize"]);
      const del = await app.inject({
        method: "DELETE",
        url: `/api/connections/${c.id}`,
        headers,
        payload: {},
      });
      expect(del.statusCode).toBe(200);
      // By the time the disconnect answers, the process was killed and has exited.
      expect(log.kills).toBeGreaterThanOrEqual(1);
      expect(log.exits).toBe(1);
      const folder = path.join(dataDir, "runtimes", c.id);
      expect(fs.existsSync(folder)).toBe(false);
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(log.requests.map((r) => r.method)).toEqual(["initialize"]);
      expect(fs.existsSync(folder)).toBe(false);
      expect(["interrupted", "failed"]).toContain(app.runs!.get(runId)!.status);
    } finally {
      await app.close();
    }
  });

  it("disconnecting during a turn returns only after the app-server has exited", async () => {
    const log = newLog();
    let store: ConnectionStore | undefined;
    let users: UserStore | undefined;
    const rec: Recording = {
      질문: {
        threadId: cx.threadId,
        turnId: cx.turnId,
        messages: [...Array.from({ length: 200 }, (_, i) => cx.delta(`w${i} `)), cx.completed("interrupted")],
        interruptAt: 200,
      },
    };
    const codex = new CodexAdapter({
      connection: (c) => codexConnectionFor(store!, users!, c),
      spawn: replaySpawn(rec, log, { delayMs: 20, exitDelayMs: 150 }),
      bundledCatalog: async () => CATALOG,
      executable: "/nonexistent/codex",
    });
    const runtimes = new RuntimeRegistry();
    runtimes.register(codex);
    const dataDir = tmp();
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db: createTestDb(),
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      notifications: { sender: async () => {} },
    });
    try {
      store = app.connections!.store;
      users = app.users!;
      const f = await createFamily(app);
      const c = store.create({
        runtime: "codex",
        authType: "api_key",
        scope: "personal",
        owner: f.users.owner,
        createdBy: f.users.owner.id,
        secret: KEY,
      });
      store.setTestResult(c.id, "passed", "ok", c.credentialVersion);
      const conv = app.conversations!.create(f.users.owner.id);
      const headers = {
        host: "localhost:3000",
        cookie: f.cookies.owner,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        "content-type": "application/json",
      };
      const sent = await app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/messages`,
        headers,
        payload: { text: "질문", runtime: "codex" },
      });
      const runId = (sent.json() as { run: Run }).run.id;
      for (let i = 0; i < 400 && !app.runs!.eventsAfter(runId, 0).some((e) => e.data.type === "delta"); i++)
        await new Promise((r) => setTimeout(r, 5));
      expect(log.exits).toBe(0);
      const del = await app.inject({
        method: "DELETE",
        url: `/api/connections/${c.id}`,
        headers,
        payload: {},
      });
      expect(del.statusCode).toBe(200);
      expect(log.kills).toBeGreaterThanOrEqual(1);
      expect(log.exits).toBe(1);
      expect(app.runs!.get(runId)!.status).toBe("interrupted");
      expect(fs.existsSync(path.join(dataDir, "runtimes", c.id))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("a run stopped while its session opens, then ended by the grace period, is still cleaned up by a disconnect", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const log = newLog();
    let store: ConnectionStore | undefined;
    let users: UserStore | undefined;
    const codex = new CodexAdapter({
      connection: (c) => codexConnectionFor(store!, users!, c),
      spawn: replaySpawn({}, log, { initializeGate: gate }),
      bundledCatalog: async () => CATALOG,
      executable: "/nonexistent/codex",
    });
    const runtimes = new RuntimeRegistry();
    runtimes.register(codex);
    const dataDir = tmp();
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db: createTestDb(),
      logger: false,
      runtimes,
      runs: { flushMs: 0, interruptGraceMs: 100 },
      notifications: { sender: async () => {} },
    });
    try {
      store = app.connections!.store;
      users = app.users!;
      const f = await createFamily(app);
      const c = store.create({
        runtime: "codex",
        authType: "api_key",
        scope: "personal",
        owner: f.users.owner,
        createdBy: f.users.owner.id,
        secret: KEY,
      });
      store.setTestResult(c.id, "passed", "ok", c.credentialVersion);
      const conv = app.conversations!.create(f.users.owner.id);
      const headers = {
        host: "localhost:3000",
        cookie: f.cookies.owner,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        "content-type": "application/json",
      };
      const sent = await app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/messages`,
        headers,
        payload: { text: "질문", runtime: "codex" },
      });
      const runId = (sent.json() as { run: Run }).run.id;
      for (let i = 0; i < 400 && !log.requests.length; i++) await new Promise((r) => setTimeout(r, 5));
      // The stop button while the app-server is still initialising: the open is aborted right away.
      await app.inject({ method: "POST", url: `/api/runs/${runId}/interrupt`, headers, payload: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(log.kills).toBeGreaterThanOrEqual(1); // before the grace period is over
      await new Promise((r) => setTimeout(r, 200)); // past the grace period: the run is over
      expect(app.runs!.get(runId)!.status).toBe("interrupted");
      expect(log.kills).toBeGreaterThanOrEqual(1);
      const del = await app.inject({
        method: "DELETE",
        url: `/api/connections/${c.id}`,
        headers,
        payload: {},
      });
      expect(del.statusCode).toBe(200);
      expect(log.exits).toBe(1);
      const folder = path.join(dataDir, "runtimes", c.id);
      expect(fs.existsSync(folder)).toBe(false);
      release();
      await new Promise((r) => setTimeout(r, 50));
      expect(log.requests.map((r) => r.method)).toEqual(["initialize"]);
      expect(fs.existsSync(folder)).toBe(false);
    } finally {
      await app.close();
    }
  });
});
