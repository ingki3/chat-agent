import type { AddressInfo } from "node:net";
import { afterEach } from "vitest";
import { CSRF_HEADER, type Run, type StreamEvent } from "@agentlee/shared";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createTestDb } from "../../src/db/client.js";
import { RuntimeRegistry, type RuntimeAdapter } from "../../src/runtime/adapter.js";
import { FakeRuntime, type FakeScript } from "../../src/runtime/fake.js";
import { createFamily } from "./permission-matrix.js";

/**
 * An app that answers with FakeRuntime (or a test's own adapter) and a reader of its event streams: what
 * `runs.test.ts` and `runs-chat-screen.test.ts` share. They are two files because the values an app registers as
 * secrets stay to the end of a file and slow its later tests (#407). Every app is closed after its test.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const apps: App[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

export let clock = 0;
export async function start(
  opts: {
    script?: FakeScript;
    heartbeatMs?: number;
    noRuntime?: boolean;
    adapter?: RuntimeAdapter;
    canResume?: boolean;
    graceMs?: number;
    beforeListen?: (app: App) => void;
  } = {},
) {
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  const fake = new FakeRuntime({
    ...(opts.script ? { script: opts.script } : {}),
    ...(opts.canResume === undefined ? {} : { canResume: opts.canResume }),
  });
  if (opts.adapter) runtimes.register(opts.adapter);
  else if (!opts.noRuntime) runtimes.register(fake);
  clock = Date.now();
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0, interruptGraceMs: opts.graceMs ?? 3000 },
    sse: { heartbeatMs: opts.heartbeatMs ?? 1000 },
  });
  apps.push(app);
  opts.beforeListen?.(app);
  const f = await createFamily(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const headers = (cookie: string, extra: Record<string, string> = {}) => ({
    host: "localhost:3000",
    cookie,
    origin: "http://localhost:3000",
    [CSRF_HEADER]: "1",
    "content-type": "application/json",
    ...extra,
  });
  const as = (cookie: string) => ({
    get: (url: string) => app.inject({ url, headers: { host: "localhost:3000", cookie } }),
    post: (url: string, payload: object = {}, extra: Record<string, string> = {}) =>
      app.inject({ method: "POST", url, headers: headers(cookie, extra), payload }),
  });
  const mom = as(f.cookies.owner);
  const conversation = () => app.conversations!.create(f.users.owner.id);
  const send = async (conversationId: string, text: string, extra: Record<string, string> = {}) =>
    mom.post(`/api/conversations/${conversationId}/messages`, { text }, extra);
  /** Opens the event stream (real HTTP, since it is SSE) and collects frames. */
  const stream = (
    runId: string,
    opts2: { cookie?: string; lastEventId?: number; signal?: AbortSignal } = {},
  ) =>
    openEvents(
      `${base}/api/runs/${runId}/events`,
      {
        cookie: opts2.cookie ?? f.cookies.owner,
        ...(opts2.lastEventId === undefined ? {} : { "last-event-id": String(opts2.lastEventId) }),
      },
      opts2.signal,
    );
  const waitRun = async (id: string, done = (r: Run) => r.endedAt !== null) => {
    for (let i = 0; i < 400; i++) {
      const r = (await mom.get(`/api/runs/${id}`)).json<Run>();
      if (done(r)) return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("run did not finish");
  };
  return { app, db, f, fake, mom, as, conversation, send, stream, waitRun, base };
}

type Frame = { id?: number; event?: string; data?: StreamEvent; comment?: string };
export async function openEvents(url: string, headers: Record<string, string>, signal?: AbortSignal) {
  const res = await fetch(url, {
    headers: { host: "localhost:3000", ...headers },
    ...(signal ? { signal } : {}),
  });
  const frames: Frame[] = [];
  let buf = "";
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  const parse = () => {
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      const f: Frame = {};
      for (const line of block.split("\n")) {
        if (line.startsWith(":")) f.comment = line.slice(1).trim();
        else if (line.startsWith("id: ")) f.id = Number(line.slice(4));
        else if (line.startsWith("event: ")) f.event = line.slice(7);
        else if (line.startsWith("data: ")) f.data = JSON.parse(line.slice(6)) as StreamEvent;
      }
      frames.push(f);
    }
  };
  /** Reads until `until(frames)` is true or the stream ends. */
  const read = async (until: (f: Frame[]) => boolean = () => false) => {
    while (reader && !until(frames)) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return { frames, ended: true };
      buf += decoder.decode(value, { stream: true });
      parse();
    }
    return { frames, ended: false };
  };
  return { status: res.status, frames, read, cancel: () => reader?.cancel().catch(() => {}) };
}
export const events = (frames: Frame[]) => frames.filter((f) => f.data).map((f) => f.data!);
export const textOf = (frames: Frame[]) =>
  events(frames)
    .flatMap((e) => (e.type === "delta" ? [e.text] : []))
    .join("");
