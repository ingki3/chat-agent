import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { spawnIsolated } from "../src/isolation/sandbox.js";
import type { RuntimeEvent } from "../src/runtime/adapter.js";
import { ClaudeAdapter } from "../src/runtime/claude.js";

/**
 * #290 C1 on the real, pinned Claude executable in its sandbox (macOS): an `ephemeral` session keeps no conversation
 * file — not while it runs, not afterwards. The model is a local stand-in (the sandbox opens only its port and the
 * tool server's: nothing outside is reached), the credential and every text are made up. CI (Linux) skips this file.
 */
const QUESTION = "QUESTION-MARKER-290";
const TOOL_OUTPUT = "TOOL-OUTPUT-MARKER-290";
const ANSWER = "ANSWER-MARKER-290";
const PROJECTS = path.join("conn", "config", "projects");

const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function serve(handler: (body: string, req: http.IncomingMessage, res: http.ServerResponse) => void) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => handler(body, req, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return (server.address() as AddressInfo).port;
}

/** One streamed Messages API answer: a tool call, or text. */
function stream(res: http.ServerResponse, block: { tool: string } | { text: string }) {
  const isTool = "tool" in block;
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
    {
      type: "content_block_start",
      index: 0,
      content_block: isTool
        ? { type: "tool_use", id: "toolu_1", name: block.tool, input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: isTool
        ? { type: "input_json_delta", partial_json: "{}" }
        : { type: "text_delta", text: block.text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: isTool ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 5 },
    },
    { type: "message_stop" },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
}

/** One question with a tool call. `files`: what the run's folder holds of it at each model request, and at the end. */
async function ask(ephemeral: boolean) {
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
      stream(res, body.includes(TOOL_OUTPUT) ? { text: ANSWER } : { tool: "mcp__agentlee__echo_time" });
    }, 500);
  });
  const mcpPort = await serve((body, req, res) => {
    const mcp = new McpServer({ name: "agentlee", version: "0.0.0" });
    mcp.registerTool("echo_time", { description: "The time" }, () => ({
      content: [{ type: "text", text: TOOL_OUTPUT }],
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
  const session = await claude.start({
    conversationId: "c-1",
    userId: "u-1",
    history: [],
    systemPrompt: "You are Agent Lee.",
    model: "claude-haiku-5-5",
    tools: ["echo_time"],
    mcp: { url: `http://127.0.0.1:${mcpPort}/mcp`, token: "run-token" },
    ephemeral,
  });
  const events: RuntimeEvent[] = [];
  try {
    for await (const e of session.turn({ text: QUESTION, model: "claude-haiku-5-5" }).events) events.push(e);
  } finally {
    await session.close();
  }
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
