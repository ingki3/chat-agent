import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect } from "vitest";
import { CSRF_HEADER, ResearchJob, type MessagePart } from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp, type BuildOptions } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createTestDb, type Db } from "../../src/db/client.js";
import { inProcessExtractor, ocrCapability } from "../../src/files/extract.js";
import { ManualClock } from "../../src/research/clock.js";
import { TURN_MARK } from "../../src/research/prompts.js";
import {
  RuntimeRegistry,
  type RuntimeAdapter,
  type RuntimeSession,
  type StartContext,
} from "../../src/runtime/adapter.js";
import { fixtureWebWorker, FIXTURE_PAGES, type FixturePage } from "../../src/runtime/fake-citations.js";
import type { WebWorker } from "../../src/web/service.js";
import { RESEARCH_FIXTURE } from "../../src/runtime/fake-research.js";
import { ResearchStore } from "../../src/research/store.js";
import { defaultScript, FakeRuntime, type FakeScript, type FakeStep } from "../../src/runtime/fake.js";
import { createFamily } from "./permission-matrix.js";

/** What the 깊이 조사 tests share (research*.test.ts): the app on the FakeRuntime, a job begun, waits, and its cleanup. */

/** The citation fixture pages and `extra` ones (#234), answered in-process. */
const withPages = (extra: readonly (FixturePage & { finalUrl?: string })[]): WebWorker => {
  const base = fixtureWebWorker();
  return async (job, proxy) => {
    const p = job.op === "fetch" ? extra.find((x) => x.url === job.url) : undefined;
    return p
      ? {
          ok: true,
          finalUrl: p.finalUrl ?? p.url,
          title: p.title,
          site: p.site,
          contentType: "text/html",
          text: p.text,
          truncated: false,
        }
      : base(job, proxy);
  };
};
export type App = Awaited<ReturnType<typeof buildApp>>;
export const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
export const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "research-"));
  closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

export const stubProxy = {
  endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
  close: async () => {},
};
export const MIN = 60_000;
export const [A] = FIXTURE_PAGES as readonly [FixturePage, ...FixturePage[]];

/** Counts the sub-researchers running at once (around the fake's turns). */
export class Counting implements RuntimeAdapter {
  active = 0;
  max = 0;
  turns: string[] = [];
  constructor(readonly inner: FakeRuntime) {}
  get id() {
    return this.inner.id;
  }
  capabilities() {
    return this.inner.capabilities();
  }
  private wrap(s: RuntimeSession): RuntimeSession {
    return {
      externalSessionId: s.externalSessionId,
      setModel: (m) => s.setModel(m),
      close: () => s.close(),
      turn: (input) => {
        this.turns.push(input.text);
        const t = s.turn(input);
        if (!input.text.startsWith(TURN_MARK.subagent)) return t;
        this.active++;
        this.max = Math.max(this.max, this.active);
        const done = () => void this.active--;
        async function* events() {
          try {
            yield* t.events;
          } finally {
            done();
          }
        }
        return { events: events(), interrupt: () => t.interrupt() };
      },
    };
  }
  /** Tests: awaited before a session starts (a slow runtime start). */
  beforeStart?: (ctx: StartContext) => Promise<void>;
  async start(ctx: StartContext) {
    await this.beforeStart?.(ctx);
    return this.wrap(await this.inner.start(ctx));
  }
  async resume(id: string, ctx: StartContext) {
    return this.wrap(await this.inner.resume(id, ctx));
  }
}

/** The default research script, with `over` answering first where it returns steps. */
export const scripted =
  (over: (text: string) => FakeStep[] | undefined): FakeScript =>
  (input, memory) =>
    over(input.text) ?? defaultScript(input, memory);

export async function start(
  o: {
    script?: FakeScript;
    db?: Db;
    clock?: ManualClock;
    limits?: NonNullable<BuildOptions["research"]>["limits"];
    notificationsNow?: () => number;
    family?: boolean;
    dataDir?: string;
    /** More fixture pages (#234), answered in-process like the citation fixtures (`finalUrl`: a redirect's target). */
    pages?: (FixturePage & { finalUrl?: string })[];
    /** The app's log lines go here (`logCapture`). */
    logStream?: NodeJS.WritableStream;
    /** Public links on, and what makes the PDFs (#386). */
    publicLinks?: boolean;
    renderer?: NonNullable<BuildOptions["renderer"]>;
  } = {},
) {
  const db = o.db ?? createTestDb();
  const fake = new FakeRuntime({ runTools: true, script: o.script ?? defaultScript });
  const counting = new Counting(fake);
  const runtimes = new RuntimeRegistry();
  runtimes.register(counting);
  runtimes.register(new FakeRuntime({ id: "codex", runTools: true }));
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      ...(o.dataDir ? { DATA_DIR: o.dataDir } : {}),
      ...(o.publicLinks ? { PUBLIC_LINKS_ENABLED: "1" } : {}),
    }),
    {
      db,
      logger: false,
      ...(o.renderer ? { renderer: o.renderer } : {}),
      ...(o.logStream ? { logStream: o.logStream } : {}),
      runtimes,
      runs: { flushMs: 0 },
      web: {
        worker: withPages(o.pages ?? []),
        fetchProxy: stubProxy as never,
        providers: ["duckduckgo"],
      },
      mcp: { skills: [SELFTEST_SKILL], egress: () => stubProxy as never },
      extract: {
        runner: inProcessExtractor(() => ocrCapability(path.join(os.tmpdir(), "agentlee-test-ocr-lang"))),
      },
      research: { ...(o.clock ? { clock: o.clock } : {}), ...(o.limits ? { limits: o.limits } : {}) },
      ...(o.notificationsNow ? { notifications: { now: o.notificationsNow } } : {}),
    },
  );
  closers.push(() => app.close());
  await app.ready();
  const f = o.family === false ? undefined : await createFamily(app);
  const api = (cookie: string, method: "POST" | "GET" | "PUT", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: {
        host: "localhost:3000",
        cookie,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        ...(payload === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  return { app, db, fake, counting, f: f!, api };
}

export async function until<T>(fn: () => T | undefined | false, what = "condition", ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
export const statusIs = (app: App, id: string, ...s: string[]) =>
  until(
    () => {
      const r = app.research!.get(id);
      return r && s.includes(r.status) ? r : undefined;
    },
    `status ${s.join("/")} (now ${app.research!.get(id)?.status})`,
  );

/** Starts a job in a new conversation of the owner; returns the job as the API shows it. */
export async function begin(
  t: Awaited<ReturnType<typeof start>>,
  text = "10월 반도체 수출을 깊이 조사해 줘",
  extra: Record<string, unknown> = {},
  conversationId?: string,
) {
  const c = conversationId ?? t.app.conversations!.create(t.f.users.owner.id).id;
  const res = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c}/research`, { text, ...extra });
  expect(res.statusCode, res.body).toBe(201);
  return { conversationId: c, job: ResearchJob.parse(res.json().job) };
}

export const sourcesOf = (db: Db, conversationId: string) =>
  (
    db.$client.prepare("select count(*) as n from sources where conversation_id = ?").get(conversationId) as {
      n: number;
    }
  ).n;

/** A job that ended without a report (#386 C16): no artifact of it, and its card's message names none. */
export const expectNoReport = (
  t: Awaited<ReturnType<typeof start>>,
  conversationId: string,
  messageId: string,
) => {
  expect(t.app.artifacts!.list(conversationId)).toEqual([]);
  const parts = t.app.conversations!.messageById(messageId)!.parts as MessagePart[];
  expect(parts.filter((p) => p.type === "artifact_ref")).toEqual([]);
};

/** Every research write fails while `on` (the database refusing), the rest of the app as usual. */
export const failingWrites = () => {
  const update = ResearchStore.prototype.update;
  const f = { on: false, refused: 0 };
  ResearchStore.prototype.update = function (this: ResearchStore, ...args: Parameters<typeof update>) {
    if (f.on) {
      f.refused++;
      throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    }
    return update.apply(this, args);
  };
  closers.push(() => {
    ResearchStore.prototype.update = update;
  });
  return f;
};

/** `script` without the planning turn's fixed wait, for a test that only waits for the plan. */
export const noPlanWait =
  (script: FakeScript): FakeScript =>
  (input, memory) => {
    const steps = script(input, memory);
    return input.text.trim().startsWith(TURN_MARK.plan) ? steps.filter((s) => !("delayMs" in s)) : steps;
  };

/** A sub-researcher that takes a moment, then writes one verified note. */
export function slowNotes(): FakeStep[] {
  return [
    { delayMs: 150 },
    { call: "web_fetch", input: { url: A.url } },
    {
      textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
    },
  ];
}
