import type { FastifyReply } from "fastify";
import { APP_BUILD_HEADER } from "@agentlee/shared";
import { BASE_HEADERS } from "./headers.js";
import { logEvent } from "./logging.js";
import { reflectedHeader } from "./secrets/http.js";
import { contentHits, finalHits, OutputGate, SECRET_BLOCKED, scrubForJson } from "./secrets/serialized.js";

/**
 * #297: one event's frame as it is written — its data checked as JSON text (field by field), then the frame whole; a
 * match left (but a chance one in a number field the stream declares the server's, `serverNumbers`): undefined (the
 * stream ends instead).
 */
export function sseFrame(
  event: string,
  data: unknown,
  id?: number,
  serverNumbers?: ReadonlySet<string>,
): string | undefined {
  const checked = scrubForJson(data, serverNumbers ? { serverNumbers } : {});
  if (!checked.ok) return undefined;
  const head = `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: `;
  const json = JSON.stringify(checked.value);
  const frame = `${head}${json}\n\n`;
  const hits = finalHits(frame);
  if (!hits.length) return frame;
  const end = head.length + json.length;
  if (hits.some(([a, b]) => a < head.length || b > end)) return undefined;
  const inData = hits.map(([a, b]): [number, number] => [a - head.length, b - head.length]);
  return contentHits(json, inData, serverNumbers).length ? undefined : frame;
}

/** Comment line interval. Keeps Cloudflare (Proxy Read Timeout, 125 s by default) and browsers from timing out. */
export const SSE_HEARTBEAT_MS = 15_000;

export type SseStream = {
  /** Sends one event. Data is JSON-encoded on a single line. */
  /** `id` becomes the SSE event id (what the browser sends back as `Last-Event-ID`). */
  send: (event: string, data: unknown, id?: number) => void;
  /** Ends the stream. Safe to call more than once. */
  close: () => void;
  /** True once the client went away or close() ran. */
  readonly closed: boolean;
  /** Runs when the stream ends for any reason. */
  onClose: (fn: () => void) => void;
  /**
   * With `onDrain` only: a write was refused (the socket's buffer is full) and the drain has not come yet — the caller
   * sends nothing more meanwhile, and no heartbeat is written. Always false without `onDrain`.
   */
  readonly blocked: boolean;
};

/**
 * Takes over the reply and starts a Server-Sent Events stream: headers are flushed immediately, an opening
 * comment is written so proxies commit the response, and a heartbeat comment follows every `heartbeatMs`.
 * Fastify hooks (onSend) do not run on hijacked replies, so the base headers — and the build of the web app (#262),
 * every stream being an `/api` route — are set here.
 */
export function openSse(
  reply: FastifyReply,
  opts: {
    heartbeatMs?: number;
    /**
     * #286 stage 2 (Q7): a stream that only ever sends its latest state. A write refused marks it `blocked` (no
     * heartbeat piles up behind it); its `drain` clears that and calls this — the caller then reads and sends the
     * state of that moment. Without it the stream writes as it always did.
     */
    onDrain?: () => void;
    /**
     * #297: the number fields of this stream's data the server makes (a meeting's times and counters): a numeric
     * secret's chance match in one does not end the stream. Every other number is checked.
     */
    serverNumbers?: ReadonlySet<string>;
  } = {},
): SseStream {
  reply.hijack();
  const res = reply.raw;
  // #297 (PR #346 r6): a header that can reflect data, as the response hook writes it (this answer skips the hook).
  const build = reply.server.appBuild ? reflectedHeader(reply.server.appBuild) : undefined;
  res.writeHead(200, {
    ...BASE_HEADERS,
    ...(build ? { [APP_BUILD_HEADER]: build } : {}),
    "Content-Type": "text/event-stream; charset=utf-8",
    // no-transform: stops intermediaries from compressing/buffering the stream.
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();

  let closed = false;
  let blocked = false;
  const listeners: (() => void)[] = [];
  const onDrain = opts.onDrain;
  /** Writes; with `onDrain`, a refused write blocks the stream until its drain. */
  const write = (chunk: string) => {
    const ok = res.write(chunk);
    if (ok || !onDrain || blocked) return;
    blocked = true;
    res.once("drain", () => {
      blocked = false;
      if (!closed) onDrain();
    });
  };
  /**
   * #297 (PR #346 r6): each unit as the client really gets it — with what was written right before it (`OutputGate`:
   * a value across two units is found too). One that would hold or complete a known value is not written (false).
   */
  const gate = new OutputGate();
  const put = (chunk: string): boolean => {
    if (gate.hits(chunk).length) return false;
    write(chunk);
    gate.wrote(chunk);
    return true;
  };
  // The opening comment through the same write (PR #293 r10): refused, the stream starts blocked — its first state is
  // read at the drain. A fixed text (PR #346 r6): never masked — left out when it would be a known value.
  put(": open\n\n");
  const heartbeat = setInterval(() => {
    if (!closed && !blocked) put(": hb\n\n");
  }, opts.heartbeatMs ?? SSE_HEARTBEAT_MS);
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    for (const fn of listeners.splice(0)) fn();
  };
  res.on("close", finish);

  const end = () => {
    if (closed) return;
    finish();
    res.end();
  };

  return {
    send(event, data, id) {
      if (closed) return;
      const frame = sseFrame(event, data, id, opts.serverNumbers);
      if (frame === undefined || !put(frame)) {
        logEvent(reply.log, "warn", "secrets.payload_blocked", { errorCode: SECRET_BLOCKED });
        return end();
      }
    },
    close: end,
    get closed() {
      return closed;
    },
    get blocked() {
      return blocked;
    },
    onClose(fn) {
      if (closed) fn();
      else listeners.push(fn);
    },
  };
}
