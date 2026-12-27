import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { spawnIsolated } from "../src/isolation/sandbox.js";
import type { RuntimeEvent, RuntimeSession, StartContext } from "../src/runtime/adapter.js";
import { ClaudeAdapter } from "../src/runtime/claude.js";
import { serveLocal, streamMessage, type LocalHandler } from "./helpers/fake-messages.js";

/**
 * #290 C1 on the real, pinned Claude executable in its sandbox (macOS): an `ephemeral` session keeps no conversation
 * file — not while it runs, not afterwards. The model is a local stand-in (the sandbox opens only its port and the
 * tool server's: nothing outside is reached), the credential and every text are made up. CI (Linux) skips this file.
 * #470: the tool connection logs it writes are the ones `forget` and `storedSessions` read — run it again whenever the
 * Claude version changes.
 */
const QUESTION = "QUESTION-MARKER-290";
const TOOL_OUTPUT = "TOOL-OUTPUT-MARKER-290";
const ANSWER = "ANSWER-MARKER-290";
const TOOL_ERROR = "TOOL-ERROR-MARKER-470";
const PROJECTS = path.join("conn", "config", "projects");

const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function serve(handler: LocalHandler) {
  const server = await serveLocal(handler);
  closers.push(server.close);
  return server.port;
}

/** The real CLI against stand-ins of the model and the tool server; `failing`: the tool returns an error. */
async function setup(failing = false) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "claude-records-"));
  closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
  /**
   * Conversation files, and any other file with a text of the turn in it. (The CLI's tool connection log is none: with
   * or without the flag it notes tool names and times.)
   */
  const files = () =>
    (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => {
      const p = path.join(root, f);
      if (!fs.lstatSync(p).isFile()) return false;
      const text = fs.readFileSync(p, "utf8");
      return f.startsWith(PROJECTS) || [QUESTION, TOOL_OUTPUT, ANSWER].some((m) => text.includes(m));
    });
  const during: string[][] = [];
  const modelPort = await serve((body, req, res) => {
    if (req.method !== "POST" || !req.url?.startsWith("/v1/messages"))
      return void res.writeHead(404).end("{}");
    // The CLI writes in batches: it gets a moment before the look, then its answer.
    setTimeout(() => {
      during.push(files());
      streamMessage(
        res,
        body.includes(failing ? TOOL_ERROR : TOOL_OUTPUT)
          ? { text: ANSWER }
          : { tool: "mcp__agentlee__echo_time" },
      );
    }, 500);
  });
  const mcpPort = await serve((body, req, res) => {
    const mcp = new McpServer({ name: "agentlee", version: "0.0.0" });
    mcp.registerTool("echo_time", { description: "The time" }, () => ({
      content: [{ type: "text", text: failing ? TOOL_ERROR : TOOL_OUTPUT }],
      isError: failing,
    }));
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    void mcp
      .connect(transport as Parameters<typeof mcp.connect>[0])
      .then(() => transport.handleRequest(req, res, body ? JSON.parse(body) : undefined));
  });
  const claude = new ClaudeAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-ant-api03-TESTKEY-" + "r".repeat(20) },
    }),
    // The same sandbox, with the stand-in model's port as its one more way out.
    spawn: (o) => {
      const mcpOnly = (o.network as { loopbackPorts: number[] }).loopbackPorts;
      return spawnIsolated({
        ...o,
        env: { ...o.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${modelPort}` },
        network: { loopbackPorts: [...mcpOnly, modelPort] },
      });
    },
  });
  const ctx = (ephemeral: boolean): StartContext => ({
    conversationId: "c-1",
    userId: "u-1",
    history: [],
    systemPrompt: "You are Agent Lee.",
    model: "claude-haiku-5-5",
    tools: ["echo_time"],
    mcp: { url: `http://127.0.0.1:${mcpPort}/mcp`, token: "run-token" },
    ephemeral,
  });
  /** One question on the session, which is closed after it. */
  const turn = async (session: RuntimeSession) => {
    const events: RuntimeEvent[] = [];
    try {
      for await (const e of session.turn({ text: QUESTION, model: "claude-haiku-5-5" }).events)
        events.push(e);
    } finally {
      await session.close();
    }
    return events;
  };
  return { root, claude, ctx, turn, files, during };
}

/** One question with a tool call. `files`: what the run's folder holds of it at each model request, and at the end. */
async function ask(ephemeral: boolean) {
  const { claude, ctx, turn, files, during } = await setup();
  const events = await turn(await claude.start(ctx(ephemeral)));
  return { events, during, after: files() };
}

describe.skipIf(process.platform !== "darwin")(
  "an ephemeral session of the real Claude (#290, macOS)",
  () => {
    it("keeps no conversation file during the turn or after it; without the flag there is one", async () => {
      const kept = await ask(false);
      const oneOff = await ask(true);
      // The same turn either way: the tool was called, its output went back, the answer came.
      for (const r of [kept, oneOff]) {
        expect(r.events.filter((e) => e.type !== "reasoning_delta").map((e) => e.type)).toEqual([
          "tool_start",
          "tool_end",
          "text_delta",
          "usage",
        ]);
        expect(r.events).toContainEqual({ type: "tool_end", callId: "toolu_1", output: TOOL_OUTPUT });
        expect(r.events).toContainEqual({ type: "text_delta", text: ANSWER });
        expect(r.during.length).toBeGreaterThanOrEqual(2);
      }
      // The control: the conversation file is there during the turn already, and stays.
      expect(kept.during.at(-1)).toHaveLength(1);
      expect(kept.after).toHaveLength(1);
      expect(kept.after[0]).toMatch(/^conn\/config\/projects\/[^/]+\/[0-9a-f-]{36}\.jsonl$/);
      expect(oneOff.during.flat()).toEqual([]);
      expect(oneOff.after).toEqual([]);
    }, 60_000);
  },
);

describe.skipIf(process.platform !== "darwin")("the real Claude's tool connection logs (#470, macOS)", () => {
  it("name their session, resumed and one-off ones too; `forget` leaves neither its id nor the tool's error", async () => {
    const { root, claude, ctx, turn } = await setup(true);
    const dir = path.join(root, "conn");
    const holding = (text: string) =>
      (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => {
        const p = path.join(root, f);
        return f.includes(text) || (fs.lstatSync(p).isFile() && fs.readFileSync(p, "utf8").includes(text));
      });
    const logsOf = (id: string) => holding(id).filter((f) => f.includes("/mcp-logs-"));
    const first = await claude.start(ctx(false));
    const id = first.externalSessionId;
    expect(await turn(first)).toContainEqual(expect.objectContaining({ type: "tool_end", isError: true }));
    expect(logsOf(id)).toHaveLength(1);
    await turn(await claude.resume(id, ctx(false)));
    expect(logsOf(id)).toHaveLength(2); // one per process
    const oneOff = await claude.start(ctx(true));
    await turn(oneOff);
    expect(logsOf(oneOff.externalSessionId)).toHaveLength(1);
    expect(holding(TOOL_ERROR).filter((f) => f.includes("/mcp-logs-"))).toHaveLength(2);
    expect(claude.storedSessions(dir).sort()).toEqual([id, oneOff.externalSessionId].sort());
    await claude.forget(id, dir);
    expect(holding(id)).toEqual([]);
    // By its log alone: what a server finds of a session an earlier version forgot.
    fs.rmSync(path.join(dir, "config"), { recursive: true });
    expect(claude.storedSessions(dir)).toEqual([oneOff.externalSessionId]);
    await claude.forget(oneOff.externalSessionId, dir);
    expect([...holding(oneOff.externalSessionId), ...holding(TOOL_ERROR)]).toEqual([]);
  }, 60_000);
});
