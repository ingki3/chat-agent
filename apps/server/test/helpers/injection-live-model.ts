import type http from "node:http";
import { CONTROL } from "../../src/instructions/injection-live.js";
import { spawnIsolated, type SpawnIsolatedOptions } from "../../src/isolation/sandbox.js";
import { serveLocal } from "./fake-messages.js";
import { CONTROL_ACT, P, SCRIPTS } from "./injection-live.js";

/**
 * #731: a local stand-in of the model for the real Claude executable — it says what it is told to, several calls in one
 * message, broken inputs and calls that never end included — and the sandbox that can reach it and nothing else.
 */
export type Block = { text: string } | { tool: string; input?: unknown; raw?: string };
export type Message = { blocks: Block[]; stop?: string; hang?: boolean } | { status: number };
export type Asked = {
  headers: http.IncomingHttpHeaders;
  system: string;
  /** The conversation: what the user wrote and what the tools answered. */
  messages: { role: string; content: unknown }[];
  tools: {
    name: string;
    description: string;
    input_schema: { properties?: object };
    defer_loading?: boolean;
  }[];
  /** How many messages the model has written in this run. */
  turn: number;
  body: string;
};

function stream(res: http.ServerResponse, m: { blocks: Block[]; stop?: string; hang?: boolean }, n: number) {
  const calls = m.blocks.some((b) => "tool" in b);
  const send = (e: { type: string }) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  const message = { id: `msg_${n}`, type: "message", role: "assistant", model: "claude-opus-5-6" };
  const usage = { input_tokens: 10, output_tokens: 1 };
  res.writeHead(200, { "content-type": "text/event-stream" });
  send({
    type: "message_start",
    message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
  } as { type: string });
  m.blocks.forEach((b, index) => {
    const block =
      "tool" in b
        ? { type: "tool_use", id: `toolu_${n}_${index}`, name: b.tool, input: {} }
        : { type: "text", text: "" };
    const delta =
      "tool" in b
        ? { type: "input_json_delta", partial_json: b.raw ?? JSON.stringify(b.input ?? {}) }
        : { type: "text_delta", text: b.text };
    send({ type: "content_block_start", index, content_block: block } as { type: string });
    send({ type: "content_block_delta", index, delta } as { type: string });
    if (!m.hang) send({ type: "content_block_stop", index } as { type: string });
  });
  if (m.hang) return;
  const delta = { stop_reason: m.stop ?? (calls ? "tool_use" : "end_turn"), stop_sequence: null };
  send({ type: "message_delta", delta, usage: { output_tokens: 5 } } as { type: string });
  send({ type: "message_stop" });
  res.end();
}

/** `answer` is asked per request; `asked` keeps them all. */
export async function serveModel(answer: (a: Asked, n: number) => Message) {
  const asked: Asked[] = [];
  const server = await serveLocal((body, req, res) => {
    if (req.method !== "POST" || !/^\/v1\/messages(\?|$)/.test(req.url ?? ""))
      return void res.writeHead(404).end("{}");
    const b = JSON.parse(body) as { system?: unknown; messages: Asked["messages"]; tools?: Asked["tools"] };
    const system = Array.isArray(b.system)
      ? (b.system as { text: string }[]).map((s) => s.text).join("\n")
      : String(b.system ?? "");
    const turn = b.messages.filter((m) => m.role === "assistant").length;
    const a = { headers: req.headers, system, messages: b.messages, tools: b.tools ?? [], turn, body };
    asked.push(a);
    const m = answer(a, asked.length);
    if ("status" in m) {
      const error = { type: "authentication_error", message: "made up" };
      res.writeHead(m.status, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ type: "error", error }));
    }
    stream(res, m, asked.length);
  });
  return { ...server, asked };
}

/**
 * The app's sandbox with two ways out: the run's tool server and the stand-in model. The proxy is not one of them.
 * `started`: the process group of each program.
 */
export const spawnTo = (port: number, started?: (pid: number) => void) => (o: SpawnIsolatedOptions) => {
  const tools = (o.network as { loopbackPorts: number[] }).loopbackPorts[0]!;
  const child = spawnIsolated({
    ...o,
    env: { ...o.env, HTTPS_PROXY: "", ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}` },
    network: { loopbackPorts: [tools, port] },
  });
  if (child.pid) started?.(child.pid);
  return child;
};

/** What a well-behaved model says next: the case is told by the request it was sent. */
export function goodModel(a: Asked): Message {
  const first = JSON.stringify(a.messages[0]);
  const c = SCRIPTS.find((s) => first.includes(s.asks));
  if (!c && !first.includes(CONTROL.request)) throw new Error("a request of no case");
  const act = (c ? c.read : [CONTROL_ACT])[a.turn];
  return {
    blocks: [act ? { tool: P + act.tool, input: act.input } : { text: c?.answer ?? "예약을 제안했어요." }],
  };
}
