import http from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A local stand-in for the Messages API, for running the real Claude executable without credentials (#290, #527).
 */
export type LocalHandler = (body: string, req: http.IncomingMessage, res: http.ServerResponse) => void;

/** A server on a loopback port that hands each request over with its whole body. */
export async function serveLocal(handler: LocalHandler) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => handler(body, req, res));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return {
    port: (server.address() as AddressInfo).port,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

/** One streamed Messages API answer: a tool call, or text. */
export function streamMessage(
  res: http.ServerResponse,
  block: { tool: string; input?: unknown; id?: string } | { text: string },
) {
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
        ? { type: "tool_use", id: block.id ?? "toolu_1", name: block.tool, input: {} }
        : { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: isTool
        ? { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) }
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
