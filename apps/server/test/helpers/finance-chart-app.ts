import { afterEach, expect } from "vitest";
import { CSRF_HEADER, type FinanceNotePart, type MessagePart, type Run } from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../../src/app.js";
import type { Renderer } from "../../src/artifacts/export.js";
import { loadConfig } from "../../src/config.js";
import { createTestDb } from "../../src/db/client.js";
import type { FinanceWorker } from "../../src/finance/service.js";
import type { RuntimeRegistry } from "../../src/runtime/adapter.js";
import { fixtureFinanceWorker } from "../../src/runtime/fake-finance.js";
import { createFamily } from "./permission-matrix.js";

/**
 * An app whose finance tools answer with the synthetic histories of `fake-finance.ts`, asked on a Saturday (#402):
 * what the tests of the chart's indicators share. They are files of their own because the values an app registers as
 * secrets stay to the end of a file and slow its later tests (#407). Every app is closed after its test.
 */

export type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

export const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");

export async function start(
  runtimes: RuntimeRegistry,
  o: {
    worker?: FinanceWorker;
    graceMs?: number;
    now?: () => number;
    renderer?: Pick<Renderer, "render">;
  } = {},
) {
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1" }), {
    db,
    logger: false,
    runtimes,
    ...(o.renderer ? { renderer: o.renderer } : {}),
    runs: { flushMs: 0, ...(o.graceMs ? { interruptGraceMs: o.graceMs } : {}) },
    mcp: {
      skills: [SELFTEST_SKILL],
      egress: () => ({
        endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
        close: async () => {},
      }),
      finance: {
        worker: o.worker ?? fixtureFinanceWorker(() => SATURDAY),
        now: o.now ?? (() => SATURDAY),
      },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const headers = (cookie: string) => ({
    host: "localhost:3000",
    cookie,
    origin: "http://localhost:3000",
    [CSRF_HEADER]: "1",
    "content-type": "application/json",
  });
  const send = async (cookie: string, conversationId: string, text: string) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/messages`,
      headers: headers(cookie),
      payload: { text },
    });
    expect(res.statusCode, res.body).toBe(201);
    return waitRun(app, (res.json() as { run: Run }).run.id);
  };
  return { app, db, f, send, headers };
}

export async function waitRun(app: App, id: string) {
  for (let i = 0; i < 1000; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      return { run: r, parts, note: parts.find((p): p is FinanceNotePart => p.type === "finance_note") };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}
