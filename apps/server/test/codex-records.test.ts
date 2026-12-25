import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { spawnIsolated } from "../src/isolation/sandbox.js";
import type { RuntimeEvent, RuntimeSession, StartContext } from "../src/runtime/adapter.js";
import { CodexAdapter, type CodexAuth } from "../src/runtime/codex.js";
import { sse, startFakeResponses } from "./helpers/fake-responses.js";

/**
 * #290 on the real, pinned Codex executable in its sandbox (macOS): an `ephemeral` session adds no record of its own
 * to the folder — not while it runs, not afterwards — next to a conversation's session that keeps its own. The model is
 * a local stand-in (the sandbox opens only its port and the tool server's: nothing outside is reached), the
 * credentials and every text are made up. CI (Linux) skips this file: run it here when the pinned version changes.
 */
const MODEL = "gpt-6.1-sol";
const AUTH: Record<CodexAuth["kind"], CodexAuth> = {
  api_key: { kind: "api_key", apiKey: "sk-proj-TESTKEY" + "x".repeat(30) },
  chatgpt: {
    kind: "chatgpt",
    accessToken: `e30.e30.FAKE${"x".repeat(20)}`,
    accountId: "acct-test",
    planType: "plus",
    refresh: () => Promise.reject(new Error("not in this test")),
  },
};
/** Every text of one session, told apart from the other sessions' by its name. */
const texts = (name: string) => ({
  instructions: `INSTRUCTIONS-${name}-290`,
  history: `HISTORY-${name}-290`,
  question: `QUESTION-${name}-290`,
  output: `TOOL-OUTPUT-${name}-290`,
  error: `TOOL-ERROR-${name}-290`,
  reasoning: `REASONING-${name}-290`,
  answer: `ANSWER-${name}-290`,
});

const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** Our tool server's stand-in: one tool that answers, one that fails. */
async function toolServer(t: () => ReturnType<typeof texts>) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const mcp = new McpServer({ name: "agentlee", version: "0.0.0" });
      mcp.registerTool("echo_time", { description: "The time" }, () => ({
        content: [{ type: "text", text: t().output }],
      }));
      mcp.registerTool("web_fetch", { description: "A page" }, () => ({
        isError: true,
        content: [{ type: "text", text: t().error }],
      }));
      const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
      void mcp
        .connect(transport as Parameters<typeof mcp.connect>[0])
        .then(() => transport.handleRequest(req, res, body ? JSON.parse(body) : undefined));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  closers.push(() => {
    server.closeAllConnections();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return (server.address() as AddressInfo).port;
}

/** One connection folder with the real app-server on the stand-in model. */
async function world(kind: CodexAuth["kind"]) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-records-"));
  closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "conn");
  /** The session asked right now. `stop`: its answer never ends. */
  let now = { t: texts(""), id: "", stop: false, step: 0, during: [] as string[][] };
  /** Files (databases and their WALs too) that hold a text or the id of a session, or are named after it. */
  const files = (t: ReturnType<typeof texts>, id: string) =>
    (fs.readdirSync(root, { recursive: true }) as string[])
      .filter((f) => {
        const p = path.join(root, f);
        if (!fs.lstatSync(p, { throwIfNoEntry: false })?.isFile()) return false;
        const bytes = fs.readFileSync(p);
        return f.includes(id) || [id, ...Object.values(t)].some((m) => bytes.includes(m));
      })
      .sort();
  const model = await startFakeResponses(() => {
    now.during.push(files(now.t, now.id));
    const n = now.step++;
    if (n === 0) return sse.call("echo_time", {}, "mcp__agentlee");
    if (n === 1) return sse.call("web_fetch", {}, "mcp__agentlee");
    const answer = sse.text(now.t.answer, { reasoning: now.t.reasoning, chunks: 1 });
    return now.stop ? { hang: answer.slice(0, -2) } : answer;
  });
  closers.push(() => model.close());
  const port = await toolServer(() => now.t);
  const codex = new CodexAdapter({
    connection: () => ({ id: "c1", dir, auth: AUTH[kind] }),
    provider: { baseUrl: model.baseUrl },
    spawn: (o) => {
      // The provider the runs use (it sends the login), at the stand-in's address — not the test provider without one.
      const config = path.join(dir, "codex-home", "config.toml");
      if (o.network !== "none")
        fs.writeFileSync(
          config,
          fs
            .readFileSync(config, "utf8")
            .replace(`model_provider = "agentlee-test"`, `openai_base_url = "${model.baseUrl}"`)
            .replace(/\[model_providers[\s\S]*$/, ""),
        );
      return spawnIsolated(o);
    },
  });
  const ctx = (t: ReturnType<typeof texts>, ephemeral: boolean): StartContext => ({
    conversationId: "c-1",
    userId: "u-1",
    history: [{ role: "user", parts: [{ type: "text", text: t.history }] }],
    systemPrompt: t.instructions,
    model: MODEL,
    tools: ["echo_time", "web_fetch"],
    mcp: { url: `http://127.0.0.1:${port}/mcp`, token: "run-token" },
    ephemeral,
  });
  /** One question in an open session, then its end. `during`: the folder at each model request and before the close. */
  const ask = async (s: RuntimeSession, t: ReturnType<typeof texts>, stop = false) => {
    const id = s.externalSessionId;
    now = { t, id, stop, step: 0, during: [] };
    const events: RuntimeEvent[] = [];
    try {
      const turn = s.turn({ text: t.question, model: MODEL });
      for await (const e of turn.events) {
        events.push(e);
        if (stop && e.type === "text_delta") await turn.interrupt();
      }
      await new Promise((r) => setTimeout(r, 500)); // what it writes a moment later
      now.during.push(files(t, id));
    } finally {
      await s.close();
    }
    return { id, events, during: now.during, after: files(t, id) };
  };
  const run = async (name: string, ephemeral: boolean, stop = false) => {
    const t = texts(name);
    return { t, ...(await ask(await codex.start(ctx(t, ephemeral)), t, stop)) };
  };
  return { codex, dir, model, ctx, files, ask, run };
}
const note = (id: string) => path.join("conn-meta", `${id}.json`);
/** What the user sees of a turn, without the session's own ids and texts. */
const shape = (r: { t: ReturnType<typeof texts>; events: RuntimeEvent[] }) =>
  r.events.map((e) => {
    let s = JSON.stringify("callId" in e ? { ...e, callId: "" } : e);
    for (const [k, v] of Object.entries(r.t)) s = s.replaceAll(v, k);
    return JSON.parse(s) as RuntimeEvent;
  });

describe.skipIf(process.platform !== "darwin")("an ephemeral session of the real Codex (#290, macOS)", () => {
  it.each(["api_key", "chatgpt"] as const)(
    "%s: adds no record during the turn or after it; a conversation's session keeps its own and is resumed",
    { tags: ["slow"], timeout: 60_000 }, // over 20 s: four app-servers of one folder, one after another
    async (kind) => {
      const w = await world(kind);
      // The control, and what the one-off must leave alone: a conversation's session in the same folder.
      const kept = await w.run("KEPT", false);
      for (const files of [kept.during.at(-1)!, kept.after]) {
        expect(files).toContainEqual(expect.stringMatching(/^conn\/codex-home\/sessions\/.+\.jsonl$/));
        expect(files).toContainEqual(expect.stringMatching(/\/state_5\.sqlite/));
        expect(files).toContainEqual(expect.stringMatching(/\/thread_history_1\.sqlite/));
      }
      const oneOff = await w.run("ONEOFF", true);
      // Three model requests and the look before the close: our own note only, each time.
      expect(oneOff.during).toEqual(Array(4).fill([note(oneOff.id)]));
      expect(oneOff.after).toEqual([note(oneOff.id)]);
      // The same turn either way: tools, their results, reasoning, answer, usage.
      expect(shape(oneOff)).toEqual(shape(kept));
      expect(shape(oneOff)).toEqual([
        { type: "tool_start", callId: "", name: "echo_time", input: {} },
        { type: "tool_end", callId: "", output: "output" },
        { type: "tool_start", callId: "", name: "web_fetch", input: {} },
        { type: "tool_end", callId: "", output: "error", isError: true },
        { type: "reasoning_delta", text: "reasoning" },
        { type: "text_delta", text: "answer" },
        expect.objectContaining({ type: "usage", inputTokens: 300, outputTokens: 21 }),
      ]);
      // Forgetting it ends without an error and takes the note; the other session's record stays and is resumed.
      await w.codex.forget(oneOff.id, w.dir);
      expect(w.files(oneOff.t, oneOff.id)).toEqual([]);
      const again = await w.codex.resume(kept.id, w.ctx(kept.t, false));
      const next = await w.ask(again, kept.t);
      expect(next.id).toBe(kept.id);
      expect(next.events).toContainEqual({ type: "text_delta", text: kept.t.answer });
      // The resumed turn brings the first one along (readable with an API key only: else the request is packed).
      if (kind === "api_key") expect(JSON.stringify(w.model.requests.at(-3)!.input)).toContain(kept.t.answer);
    },
  );

  it("stopped in the middle of its answer: no record either", async () => {
    const w = await world("api_key");
    const r = await w.run("STOPPED", true, true);
    // It got as far as the answer, whose end never came (a finished turn counts three requests).
    expect(r.events).toContainEqual({ type: "text_delta", text: r.t.answer });
    expect(r.events.at(-1)).toMatchObject({ type: "usage", inputTokens: 200 });
    expect(r.during).toEqual(Array(4).fill([note(r.id)]));
    expect(r.after).toEqual([note(r.id)]);
    await w.codex.forget(r.id, w.dir);
    expect(w.files(r.t, r.id)).toEqual([]);
  }, 60_000);
});
