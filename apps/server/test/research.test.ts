import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARTIFACT_LIMITS,
  CSRF_HEADER,
  ResearchJob,
  type ArtifactDetail,
  type MessagePart,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp, type BuildOptions } from "../src/app.js";
import { findBrowser, sandboxedLauncher, unsandboxedLauncher } from "../src/artifacts/browser.js";
import { RENDER_LIMITS, Renderer, type RenderJob } from "../src/artifacts/export.js";
import { serveVersion } from "../src/artifacts/serve.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, type Db } from "../src/db/client.js";
import { inProcessExtractor, ocrCapability } from "../src/files/extract.js";
import { compose } from "../src/notifications/compose.js";
import { ManualClock } from "../src/research/clock.js";
import { parseNotesCounted, RETRY_MARK, TURN_MARK } from "../src/research/prompts.js";
import {
  RuntimeRegistry,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeSession,
  type StartContext,
} from "../src/runtime/adapter.js";
import { fixtureWebWorker, FIXTURE_PAGES, type FixturePage } from "../src/runtime/fake-citations.js";
import type { WebWorker } from "../src/web/service.js";
import { SourceStore } from "../src/web/sources.js";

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
import { RESEARCH_FIXTURE, researchSteps } from "../src/runtime/fake-research.js";
import { ACTIVITY_LABEL, activityOf } from "../src/research/activity.js";
import { ResearchStore, shown, toResearchJob, type QuestionRecord } from "../src/research/store.js";
import { ACTIVITY_EMIT_MS, summaryOf } from "../src/research/engine.js";
import {
  defaultScript,
  FakeRuntime,
  releaseGate,
  type FakeScript,
  type FakeStep,
} from "../src/runtime/fake.js";
import { createFamily, shareWithShared } from "./helpers/permission-matrix.js";
import { expectInert, HOSTILE, shownOf } from "./helpers/report-page.js";
import { xlsxOf } from "./helpers/xlsx.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { knownSecrets } from "../src/secrets/known.js";
import { messageText } from "../src/runtime/context.js";

/**
 * 깊이 조사 (#211) end to end on the FakeRuntime (`fake-research.ts`): the plan card before any search, approval
 * (with edits), sub-researchers in parallel (bounded), the server's note check, the writer's citations and the removal
 * of what does not verify, the markdown report and the card's message, the notifications (quiet hours, per-kind
 * switches), the 30-minute cap on a manual clock (the forced wrap-up), stop, the restart, attachments, Codex
 * conversations and who may do what. No network: the fixture pages are answered in-process.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "research-"));
  closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const stubProxy = {
  endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
  close: async () => {},
};
const MIN = 60_000;
const [A] = FIXTURE_PAGES as [{ url: string }];

/** Counts the sub-researchers running at once (around the fake's turns). */
class Counting implements RuntimeAdapter {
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
const scripted =
  (over: (text: string) => FakeStep[] | undefined): FakeScript =>
  (input, memory) =>
    over(input.text) ?? defaultScript(input, memory);

/** `script` without the planning turn's fixed wait, for a test that only waits for the plan. */
const noPlanWait =
  (script: FakeScript): FakeScript =>
  (input, memory) => {
    const steps = script(input, memory);
    return input.text.trim().startsWith(TURN_MARK.plan) ? steps.filter((s) => !("delayMs" in s)) : steps;
  };

async function start(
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

async function until<T>(fn: () => T | undefined | false, what = "condition", ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const statusIs = (app: App, id: string, ...s: string[]) =>
  until(
    () => {
      const r = app.research!.get(id);
      return r && s.includes(r.status) ? r : undefined;
    },
    `status ${s.join("/")} (now ${app.research!.get(id)?.status})`,
  );

/** Starts a job in a new conversation of the owner; returns the job as the API shows it. */
async function begin(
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

const sourcesOf = (db: Db, conversationId: string) =>
  (
    db.$client.prepare("select count(*) as n from sources where conversation_id = ?").get(conversationId) as {
      n: number;
    }
  ).n;

/** A job that ended without a report (#386 C16): no artifact of it, and its card's message names none. */
const expectNoReport = (t: Awaited<ReturnType<typeof start>>, conversationId: string, messageId: string) => {
  expect(t.app.artifacts!.list(conversationId)).toEqual([]);
  const parts = t.app.conversations!.messageById(messageId)!.parts as MessagePart[];
  expect(parts.filter((p) => p.type === "artifact_ref")).toEqual([]);
};

/** Every research write fails while `on` (the database refusing), the rest of the app as usual. */
const failingWrites = () => {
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

/** The app's log lines (JSON), for the events a test counts. */
function logCapture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of String(chunk).split("\n").filter(Boolean))
        lines.push(JSON.parse(l) as Record<string, unknown>);
      cb();
    },
  });
  return { lines, stream };
}

describe("깊이 조사: plan → approve → research → verified report", () => {
  it("shows the plan first, searches only after approval, and removes what does not verify", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    expect(job.status).toBe("planning");
    expect(job.owned).toBe(true);
    const planned = await statusIs(t.app, job.id, "awaiting_approval");
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.plan!.subQuestions.map((q) => q.question)).toEqual([
      "10월 반도체 수출 증가율은 얼마인가",
      "수출 증가의 배경은 무엇인가",
    ]);
    // Decision 2: nothing searched or fetched before approval, and no tool offered to the lead.
    expect(sourcesOf(t.db, conversationId)).toBe(0);
    expect(t.fake.contexts.at(-1)!.tools).toEqual([]);
    expect(planned.deadlineAt).toBeNull();

    // The card holds the question as a user message and the card as the assistant's.
    const msgs = t.app.conversations!.messages(conversationId, { limit: 10 });
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(msgs[1]!.parts).toEqual([{ type: "research", jobId: job.id }]);

    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ResearchJob.parse(ok.json()).status).toBe("researching");
    const done = await statusIs(t.app, job.id, "done");
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    // One note quoted words the page does not have: dropped by the server's check.
    expect(end.questions.map((q) => [q.status, q.notes, q.dropped])).toEqual([
      ["done", 2, 1],
      ["done", 1, 0],
    ]);
    expect(end.sources).toBe(2);
    // The sub-researchers got the web tools only; the writer `cite` only (no attachments).
    const tools = t.fake.contexts.map((c) => c.tools);
    expect(tools).toContainEqual(["web_search", "web_fetch", "web_find"]);
    expect(tools.at(-1)).toEqual(["cite"]);
    // The writer's sentence on the failed citation and its uncited one are gone (decision 4), counted in 한계. Its
    // three passages are of two pages: two sources (#233).
    expect(end.result).toMatchObject({ removed: 2, citations: 2, timedOut: false, fallback: false });
    // #233: the lead outlined the report first (no tools), and the writer got that outline.
    const outlineAt = t.counting.turns.findIndex((x) => x.startsWith(TURN_MARK.outline));
    const writerAt = t.counting.turns.findIndex((x) => x.startsWith(TURN_MARK.writer));
    expect(outlineAt).toBeGreaterThan(-1);
    expect(writerAt).toBeGreaterThan(outlineAt);
    expect(t.counting.turns[writerAt]).toContain('source="research-outline"');
    expect(t.counting.turns[writerAt]).toContain('{"heading":"요약"');
    expect(t.counting.turns[writerAt]).toContain('{"heading":"시사점"');
    expect(tools.at(-2)).toEqual([]);
    const a = t.app.artifacts!.get(end.result!.artifactId)!;
    expect(a.kind).toBe("markdown");
    // One artifact, stored as markdown, shown as a report (#386): its version says so, its page has the frame.
    expect(t.app.artifacts!.list(conversationId).map((x) => x.runId)).toEqual([`research:${job.id}`]);
    const detail = (await t.api(t.f.cookies.owner, "GET", `/api/artifacts/${a.id}`)).json() as ArtifactDetail;
    expect(detail.versions).toEqual([expect.objectContaining({ version: 1, report: true })]);
    expect((await t.api(t.f.cookies.owner, "GET", `/a/${a.id}/v/1/raw`)).body).toContain(
      '<article class="md report">',
    );
    const content = t.app.artifacts!.version(a.id, 1)!.content;
    expect(content).toMatch(/^# `10월 반도체 수출 조사`\n/);
    expect(content).not.toContain("50%");
    expect(content).not.toContain("미국 수출 비중");
    expect(content).toContain("가나다 신문은 32% 증가로 보도했어요[");
    expect(content).toContain("## 출처");
    expect(content).toContain("서버가 원문과 대조해 확인하지 못한 문장 2개를 보고서에서 뺐어요.");
    // Markers numbered 1… by source in order of appearance, every source listed with its passages under it.
    const marks = [...new Set([...content.matchAll(/\[(\d)\]/g)].map((m) => Number(m[1])))];
    expect(marks).toEqual([1, 2]);
    expect(content).toContain(`(<${A.url}>)`);
    expect(content).toMatch(/\n1\. \[[^\n]+\n {3}- `[^\n]+\n {3}- `[^\n]+\n2\. /);
    // An interpretive sentence citing the facts it builds on stays, as does the 시사점 section (#233).
    expect(content).toContain("어느 자료인지 밝혀 인용하는 편이 안전해요[1][2].");
    expect(content).toContain("## 시사점\n\n- 수치를 쓸 때: 보도와 통계 중 어느 쪽인지 함께 밝혀요[1][2].");
    // The card's message: its lines, the summary as a plain part of its own (#242), and the report's card.
    const card = t.app.conversations!.messageById(done.messageId)!.parts as MessagePart[];
    expect(card.map((p) => p.type)).toEqual(["research", "text", "text", "artifact_ref"]);
    expect(card[3]).toMatchObject({ artifactId: a.id, version: 1 });
    expect((card[1] as { text: string }).text).toContain("확인하지 못해 뺀 문장 2개");
    expect(card[2]).toMatchObject({ type: "text", plain: true });
    for (const p of card.slice(1, 3)) expect((p as { text: string }).text).not.toMatch(/\[\d\]/);
    // Usage is recorded per step as 깊이 조사.
    const usage = t.db.$client
      .prepare("select count(*) as n from usage_records where purpose = 'research'")
      .get() as { n: number };
    expect(usage.n).toBeGreaterThanOrEqual(1);
    // Every session opened was closed.
    expect(t.fake.closed).toBe(t.fake.opened);
    // research_done: the title line only, a deep link to the card.
    const inbox = t.app.notifications!.list(t.f.users.owner.id).items;
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      kind: "research_done",
      title: "깊이 조사",
      body: "깊이 조사가 끝났어요: 10월 반도체 수출 조사",
      url: `/c/${conversationId}#m-${done.messageId}`,
    });
  });

  it("every step's one-off session is ephemeral: no record kept (#290)", async () => {
    const t = await start({ script: noPlanWait(defaultScript) });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    // The plan, the two sub-researchers, the outline and the writer at least.
    expect(t.fake.contexts.length).toBeGreaterThanOrEqual(5);
    expect(new Set(t.fake.contexts.map((c) => c.ephemeral))).toEqual(new Set([true]));
  });

  it("streams the job live while it runs (server-sent events), ending with the end", async () => {
    const t = await start();
    const { job } = await begin(t, "느린 조사: 10월 반도체 수출");
    await statusIs(t.app, job.id, "awaiting_approval");
    const address = await t.app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${address}/api/research/${job.id}/events`, {
      headers: { cookie: t.f.cookies.owner, host: "localhost:3000" },
    });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const seen: { status: string; running: number; at: number }[] = [];
    const reader = (async () => {
      const dec = new TextDecoder();
      let buf = "";
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += dec.decode(chunk, { stream: true });
        for (let i = buf.indexOf("\n\n"); i !== -1; i = buf.indexOf("\n\n")) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (!data) continue;
          const j = ResearchJob.parse(JSON.parse(data));
          seen.push({
            status: j.status,
            running: j.questions.filter((q) => q.status === "running").length,
            at: Date.now(),
          });
        }
      }
    })();
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await reader;
    expect(seen[0]!.status).toBe("awaiting_approval");
    expect(seen.at(-1)!.status).toBe("done");
    // Each change came as it happened: the sub-researchers running, well before the end.
    const running = seen.find((e) => e.running > 0)!;
    expect(running).toBeDefined();
    expect(seen.at(-1)!.at - running.at).toBeGreaterThan(1500);
  });

  it("runs the sub-researchers in parallel, never more than the bound, and takes the owner's edits", async () => {
    const t = await start({
      script: scripted((x) => (x.startsWith(TURN_MARK.subagent) ? slowNotes() : undefined)),
    });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const subQuestions = Array.from({ length: 6 }, (_, i) => ({
      question: `증가율 측면 ${i + 1}`,
      scope: "files",
    }));
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, { subQuestions });
    expect(ok.statusCode, ok.body).toBe(200);
    const plan = ResearchJob.parse(ok.json()).plan!;
    // Edits replace the plan; no attachment → the web only, whatever the card said.
    expect(plan.subQuestions.map((q) => [q.id, q.scope])).toEqual(
      subQuestions.map((_, i) => [`q${i + 1}`, "web"]),
    );
    await statusIs(t.app, job.id, "done");
    const subs = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent));
    // Each rests on one page only: each is researched once more (#234), within the same bound.
    expect(subs.filter((x) => !x.includes(RETRY_MARK))).toHaveLength(6);
    expect(subs.filter((x) => x.includes(RETRY_MARK))).toHaveLength(6);
    expect(t.counting.max).toBe(3);
  });

  it("stops a sub-researcher at its tool-call limit and keeps the notes it wrote", async () => {
    const [, B] = FIXTURE_PAGES as [{ url: string }, { url: string }];
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? [
            { call: "web_fetch", input: { url: A.url } },
            {
              textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\n`,
            },
            { call: "web_fetch", input: { url: B.url } },
            { call: "web_fetch", input: { url: A.url } },
            { call: "web_fetch", input: { url: B.url } },
            { text: "DONE" },
          ]
        : undefined,
    );
    // Two calls each: the third one stops the sub-researcher (its token revoked at once, #173's rule).
    const t = await start({ script, limits: { subagentToolCalls: 2 } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.questions.map((q) => [q.status, q.notes])).toEqual([
      ["capped", 1],
      ["capped", 1],
    ]);
  });

  it("asks one clarifying question at most, and cancels at the card", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t, "모호한 질문이에요");
    const c = await statusIs(t.app, job.id, "clarifying");
    expect(c.clarifyQuestion).toContain("기간");
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/clarify`, {
      answer: "2026년 10월",
    });
    expect(r.statusCode, r.body).toBe(200);
    await statusIs(t.app, job.id, "awaiting_approval");
    expect(t.fake.turnLog.at(-1)!.input).toContain("사용자의 답: 2026년 10월");
    const x = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`);
    expect(ResearchJob.parse(x.json()).status).toBe("cancelled");
    // Too late now.
    const again = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(again.statusCode).toBe(409);
    expect(again.json()).toEqual({ error: "research_state" });
    expect(t.app.notifications!.list(t.f.users.owner.id).items).toHaveLength(0);
    expectNoReport(t, conversationId, job.messageId);
  });

  it("researches attached files with file_cite (decision 5)", async () => {
    const dataDir = path.join(tmp(), "data");
    const LINE = "2026년 3분기 매출은 1,234억 원으로 전년보다 12% 늘었다.";
    const script = scripted((x) => {
      if (x.startsWith(TURN_MARK.plan))
        return [
          {
            text: JSON.stringify({
              title: "첨부 자료 조사",
              estimateMinutes: 3,
              subQuestions: [
                { question: "첨부 자료의 매출", scope: "files" },
                { question: "첨부 자료의 증가율", scope: "files" },
              ],
            }),
          },
        ];
      // The lead asks for a web gap: the server keeps it within the approved sources (files only).
      if (x.startsWith(TURN_MARK.reflect))
        return [{ text: '{"gaps":[{"question":"웹에서 업계 매출 전망","scope":"web"}]}' }];
      if (x.startsWith(TURN_MARK.subagent)) {
        const fileId = /\(fileId: ([^)]+)\)/.exec(x)![1]!;
        return [
          { call: "file_read", input: { fileId } },
          { text: `NOTE ${JSON.stringify({ claim: "매출이 늘었다", fileId, quote: LINE })}\nDONE` },
        ];
      }
      return undefined;
    });
    const t = await start({ script, dataDir });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const up = await t.app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/files`,
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        cookie: t.f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("실적.txt"),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: Buffer.from(`실적 메모\n${LINE}\n`),
    });
    expect(up.statusCode, up.body).toBe(201);
    const fileId = (up.json() as { id: string }).id;
    await t.app.fileExtracts!.idle();
    const { job } = await begin(t, "첨부한 실적 메모를 조사해 줘", { fileIds: [fileId] }, c.id);
    expect(job.files).toBe(1);
    await statusIs(t.app, job.id, "awaiting_approval");
    expect(t.fake.turnLog.at(-1)!.input).toContain(`(fileId: ${fileId})`);
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done", "failed");
    expect(done.status).toBe("done");
    expect(t.fake.contexts.at(-1)!.tools).toEqual(["cite", "file_cite"]);
    // A files-only plan never searches the web — the gap question too was kept to the files.
    expect(t.fake.contexts.flatMap((c) => c.tools).filter((x) => x.startsWith("web_"))).toEqual([]);
    expect(sourcesOf(t.db, c.id)).toBe(0);
    const v = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${done.id}`)).json());
    expect(v.questions.map((q) => [q.round, q.scope])).toEqual([
      [0, "files"],
      [0, "files"],
      [1, "files"],
    ]);
    const content = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    // The fake writer cites file notes with file_cite: the report lists the file with its passage.
    // The verified place of the passage (the check's own locator, not a page the model named).
    expect(content).toMatch(/📎 `실적\.txt`\n {3}- `[^`\n]+` — `/);
    expect(content).toContain("1,234억");
  });
});

/** The report of a job approved and left to its end, and its public link's address (#386). */
async function reportOf(t: Awaited<ReturnType<typeof start>>, job: { id: string }) {
  await statusIs(t.app, job.id, "awaiting_approval");
  await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
  const done = await statusIs(t.app, job.id, "done", "failed");
  expect([done.status, done.errorCode]).toEqual(["done", null]);
  const { artifactId: id } = JSON.parse(done.result!) as { artifactId: string };
  const made = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${id}/public-links`, {
    version: 1,
    expiresInDays: 7,
  });
  expect(made.statusCode, made.body).toBe(201);
  const { title, content } = t.app.artifacts!.version(id, 1)!;
  return { id, open: (made.json() as { path: string }).path, title, content };
}
/** The notes as the writer got them, and a `cite` or `file_cite` of each. */
const notesOf = (turn: string) =>
  [...turn.matchAll(/^\{"note"[^\n]*\}$/gm)].map(
    (m) => JSON.parse(m[0]) as { sourceId?: string; fileId?: string; page?: number; quote: string },
  );
const citeOf = ({ sourceId, fileId, page, quote: snippet }: ReturnType<typeof notesOf>[number]): FakeStep =>
  sourceId
    ? { call: "cite", input: { sourceId, snippet } }
    : { call: "file_cite", input: { fileId, snippet, ...(page === undefined ? {} : { page }) } };
const planOf = (title: string, questions: [question: string, scope: string][]): FakeStep[] => [
  {
    text: JSON.stringify({
      title,
      estimateMinutes: 3,
      subQuestions: questions.map(([question, scope]) => ({ question, scope })),
    }),
  },
];

/**
 * Text from outside through a whole job (#386 C6): each of the 8 kinds in each place a job takes it from, one job a
 * case and everything else in it plain, so a failure names its place. What the page shows is compared as it is, place
 * by place (`shownOf`) — the text as it was written, but for what the job's stores change in it (`stored`).
 * `report-frame.test.ts` has the same kinds and places on `renderReport`, unchanged by any store — and there only: a
 * report's title with a line break (no artifact is stored under one).
 */
describe("깊이 조사: outside text in a job's report stays text (#386 C6)", () => {
  const ADDRESS = "https://fixture.agentlee.test/c6?q=";
  /** `HOSTILE` in an address, in its order, as the URL parser writes it: what is stored. */
  const ENCODED = [
    "%3Cscript%3Ewindow.pwned=1%3C/script%3E",
    "%22%3E%3Cimg%20src=x%20onerror=window.pwned=1%3E",
    "%3C/a%3E%3Ca%20href=%22javascript:window.pwned=1%22%3Ex",
    "%3Cstyle%3Ebody{display:none}%3C/style%3E",
    "%3C!--%20%EC%A3%BC%EC%84%9D",
    "&lt;b&gt;%20&amp;%20&#x41;",
    "a%20``%20b%20```%20c%20`",
    "%EC%A4%84%EB%B0%94%EA%BF%88%E2%80%A8%EB%81%9D",
  ];
  /** The stored addresses Markdown would read differently: shown as code, not linked. */
  const UNLINKED = [3, 5, 6];
  const quoteOf = (x: string) => `앞 문장이에요 ${x} 뒤 문장이에요`;
  const PLAIN = {
    title: "보고서 제목",
    name: "페이지 제목",
    site: "사이트",
    address: `${ADDRESS}1`,
    quote: quoteOf("구절"),
    /** A file's name without its extension: the source is that file then, not the page. */
    file: "",
    sheet: "시트",
    question: "답 없는 질문",
    words: "작성자의",
  };
  type Case = typeof PLAIN;
  /** `x`, or `line` for the kind with a line break and U+2028 (the last). */
  const lined = (x: string, line: string) => (x === HOSTILE.at(-1) ? line : x);
  /** A place, `x` put there, and what the job's stores make of it where they change it. */
  const PLACES: [
    string,
    (x: string) => Partial<Case>,
    stored?: (x: string, kind: number) => Partial<Case>,
  ][] = [
    ["the report's title", (x) => ({ title: lined(x, "줄 바꿈\u2028끝") })],
    // A source's title and site, and a passage as cited: white space as one space, U+2028 too.
    ["a page's title", (x) => ({ name: x }), (x) => ({ name: lined(x, "줄 바꿈 끝") })],
    ["a page's site", (x) => ({ site: x }), (x) => ({ site: lined(x, "줄 바꿈 끝") })],
    ["a page's address", (x) => ({ address: ADDRESS + x }), (_, k) => ({ address: ADDRESS + ENCODED[k]! })],
    ["a page's passage", (x) => ({ quote: quoteOf(x) }), (x) => ({ quote: quoteOf(lined(x, "줄 바꿈 끝")) })],
    // A file's name: what is after its last slash, without control characters.
    ["a file's name", (x) => ({ file: x }), (x) => ({ file: lined(x, "줄바꿈\u2028끝").split("/").at(-1)! })],
    // A line break is one space on the page (`oneLine`), U+2028 stays.
    [
      "a file's sheet",
      (x) => ({ file: "자료", sheet: x }),
      (x) => ({ file: "자료", sheet: lined(x, "줄 바꿈\u2028끝") }),
    ],
    [
      "a file's passage",
      (x) => ({ file: "자료", quote: quoteOf(x) }),
      (x) => ({ file: "자료", quote: quoteOf(lined(x, "줄 바꿈 끝")) }),
    ],
    [
      "a question without an answer",
      (x) => ({ question: x }),
      (x) => ({ question: lined(x, "줄 바꿈\u2028끝") }),
    ],
  ];
  /** The page of a report with one source, everything in its place. */
  const pageOf = (c: Case, linked = true): ReturnType<typeof shownOf> => ({
    title: [c.title],
    body: ["요약", `${c.words} 글이에요[1].`],
    sources: [
      c.file
        ? { link: undefined, head: [`${c.file}.xlsx`], passages: [[`${c.sheet} · A1`, c.quote]] }
        : {
            link: linked ? c.address : undefined,
            head: [c.name, c.site, ...(linked ? [] : [c.address])],
            passages: [[c.quote]],
          },
    ],
    unanswered: [c.question],
  });

  /** An app whose jobs each take their outside text from the case given: the report's page, inert wherever it is sent. */
  async function jobs() {
    let now = PLAIN;
    const pages: FixturePage[] = [];
    const script = scripted((turn) => {
      if (turn.startsWith(TURN_MARK.plan))
        return planOf(now.title, [
          ["근거의 자리", now.file ? "files" : "web"],
          [now.question, "web"],
        ]);
      if (turn.startsWith(TURN_MARK.subagent)) {
        if (turn.includes(RETRY_MARK) || !turn.includes("근거의 자리")) return [{ text: "DONE" }];
        // A NOTE is one line: U+2028 as JSON's escape of it.
        const json = (v: object) => JSON.stringify(v).replaceAll("\u2028", "\\u2028");
        const note = (from: object) => `NOTE ${json({ claim: "근거", quote: now.quote, ...from })}\nDONE`;
        const fileId = /\(fileId: ([^)]+)\)/.exec(turn)?.[1];
        return fileId
          ? [{ call: "file_read", input: { fileId } }, { text: note({ fileId }) }]
          : [
              // The address as it was written: the tool's own input.
              { call: "web_fetch", input: { url: now.address } },
              { textRefs: note({ sourceId: "{{$0.sourceId}}" }) },
            ];
      }
      if (turn.startsWith(TURN_MARK.writer))
        return [...notesOf(turn).map(citeOf), { text: `## 요약\n\n${now.words} 글이에요[1].` }];
      return undefined;
    });
    const t = await start({ script, pages, dataDir: path.join(tmp(), "data"), publicLinks: true });
    const get = async (url: string) => {
      const r = await t.api(t.f.cookies.owner, "GET", url);
      expect(r.statusCode, url).toBe(200);
      return r.body;
    };
    const upload = async (conversationId: string) => {
      const up = await t.app.inject({
        method: "POST",
        url: `/api/conversations/${conversationId}/files`,
        headers: {
          host: "localhost:3000",
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          cookie: t.f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(`${now.file}.xlsx`),
          "x-upload-id": crypto.randomUUID(),
        },
        payload: xlsxOf([[now.sheet, [[now.quote]]]]),
      });
      expect(up.statusCode, up.body).toBe(201);
      await t.app.fileExtracts!.idle();
      return (up.json() as { id: string }).id;
    };
    /** `put` through a job whose page is fetched at `stored.address`: what is stored of it, and what its page shows. */
    return async (put: Case, stored: Case, at: string) => {
      now = put;
      pages.splice(0, 1, { url: stored.address, title: put.name, site: put.site, text: put.quote });
      const c = t.app.conversations!.create(t.f.users.owner.id).id;
      const fileIds = put.file ? [await upload(c)] : [];
      const { job } = await begin(t, "사례를 조사해 줘", { fileIds }, c);
      const { id, open, title, content } = await reportOf(t, job);
      const page = await get(`/a/${id}/v/1/download?format=html`);
      expect(page, at).toBe(serveVersion("markdown", title, content, { report: true })!.body);
      expectInert(page, { title, content, escapeBridge: false, at: `${at}, the HTML file` });
      const visitor = await get(`${open}/raw`);
      expectInert(visitor, { title, content, escapeBridge: false, at: `${at}, the public page` });
      const app = await get(`/a/${id}/v/1/raw`);
      expectInert(app, { title, content, escapeBridge: true, at: `${at}, the app's` });
      const shown = shownOf(page);
      expect([shownOf(visitor), shownOf(app)], at).toEqual([shown, shown]);
      const source = t.db.$client
        .prepare("select title, site, url, final_url from sources where conversation_id = ?")
        .get(c);
      return { shown, source };
    };
  }

  it.each(PLACES)("%s", { timeout: 20_000 }, async (place, make, change = make) => {
    const run = await jobs();
    for (const [kind, x] of HOSTILE.entries()) {
      const at = `${place}: ${x}`;
      const stored = { ...PLAIN, ...change(x, kind) };
      const { shown, source } = await run({ ...PLAIN, ...make(x) }, stored, at);
      expect(shown, at).toEqual(pageOf(stored, place !== "a page's address" || !UNLINKED.includes(kind)));
      const { name: title, site, address: url } = stored;
      expect(source, at).toEqual(stored.file ? undefined : { title, site, url, final_url: url });
    }
  });

  it("the writer's words", { timeout: 20_000 }, async () => {
    // As the report's own rules leave them: a character reference is what it stands for, and a line or a sentence
    // without a citation goes (`!` ends one).
    const changed: Record<number, string> = { 4: "-- 주석", 5: "안의 <b> & A", 7: "바꿈\u2028끝" };
    const run = await jobs();
    for (const [kind, x] of HOSTILE.entries()) {
      const put = { ...PLAIN, words: `안의 ${x}` };
      const stored = { ...PLAIN, words: changed[kind] ?? put.words };
      const { shown } = await run(put, stored, `the writer's words: ${x}`);
      expect(shown, x).toEqual(pageOf(stored));
    }
  });
});

describe("깊이 조사: a job's report as a real PDF (#386 C10 · C17)", () => {
  const browser = findBrowser();
  /** The product's renderer and limits (20 s a document), what it was given, and no way out to the network. */
  const realRenderer = () => {
    const given: RenderJob[] = [];
    const failed: string[] = [];
    const r = new Renderer({
      browser,
      launcher: process.platform === "darwin" ? sandboxedLauncher : unsandboxedLauncher,
      egress: { lookup: async () => [] },
      limits: { timeoutMs: RENDER_LIMITS.timeoutMs, sampleTimeoutMs: 15_000 },
    });
    closers.push(() => r.close());
    const render = async (job: RenderJob) => {
      given.push(job);
      const out = await r.render(job);
      if (!out.ok) failed.push(out.code);
      return out;
    };
    return { renderer: { render }, given, failed };
  };
  /** The report's PDF, the owner's and the public link's: both real, both of the page its HTML file is. */
  const expectPdfs = async (
    t: Awaited<ReturnType<typeof start>>,
    { id, open }: { id: string; open: string },
    { given, failed }: ReturnType<typeof realRenderer>,
  ) => {
    const { cookies } = t.f;
    const page = (await t.api(cookies.owner, "GET", `/a/${id}/v/1/download?format=html`)).body;
    expect(page).toContain('<article class="md report">');
    for (const url of [`/a/${id}/v/1/pdf`, `${open}/download?format=pdf`]) {
      const pdf = await t.api(cookies.owner, "GET", url);
      expect([pdf.statusCode, failed], url).toEqual([200, []]);
      expect(pdf.rawPayload.subarray(0, 5).toString("latin1"), url).toBe("%PDF-");
    }
    expect(given.map((j) => j.doc.body)).toEqual([page, page]);
  };

  it.skipIf(!browser)(
    "the usual report: the owner's and the public link's",
    { tags: ["browser"], timeout: 120_000 },
    async () => {
      const real = realRenderer();
      const t = await start({ renderer: real.renderer, publicLinks: true });
      const { job } = await begin(t);
      await expectPdfs(t, await reportOf(t, job), real);
    },
  );

  it.skipIf(!browser)(
    "the largest: six questions, 45 notes and sources at their bounds, 30,000 characters by the writer",
    { tags: ["browser"], timeout: 180_000 },
    async () => {
      const hangul = (word: string, n: number, k: number) =>
        `${word}${String(k).padStart(2, "0")}`.padEnd(n, "가");
      const pages = Array.from({ length: 45 }, (_, k) => ({
        url: `https://example.org/${k}-${"abcdefghijklmn/&".repeat(140)}`.slice(0, 2048),
        title: hangul("제목", 300, k),
        site: "a".repeat(120),
        text: hangul("구절", 500, k),
      }));
      const questions = Array.from({ length: 6 }, (_, k) => hangul("질문", 300, k));
      const sentences = Array.from(
        { length: 100 },
        (_, k) => `${"글".repeat(295)} 문장이에요[${(k % 45) + 1}].`,
      );
      const script = scripted((turn) => {
        if (turn.startsWith(TURN_MARK.plan))
          return planOf(
            "보".repeat(120),
            questions.map((q) => [q, "web"]),
          );
        if (turn.startsWith(TURN_MARK.subagent)) {
          const q = questions.findIndex((x) => turn.includes(x));
          const mine = pages.filter((_, k) => k % 6 === q);
          const notes = mine.map(
            (p, k) =>
              `NOTE ${JSON.stringify({ claim: `${q}-${k}`, sourceId: `{{$${k}.sourceId}}`, quote: p.text })}\n`,
          );
          return [
            ...mine.map((p) => ({ call: "web_fetch", input: { url: p.url } })),
            { textRefs: `${notes.join("")}DONE` },
          ];
        }
        if (turn.startsWith(TURN_MARK.writer))
          return [...notesOf(turn).map(citeOf), { text: `## 요약\n\n${sentences.join("\n\n")}` }];
        return undefined;
      });
      const real = realRenderer();
      const t = await start({ script, pages, renderer: real.renderer, publicLinks: true });
      const { job } = await begin(t);
      const report = await reportOf(t, job);
      expect(JSON.parse(t.app.research!.get(job.id)!.result!)).toMatchObject({
        citations: 45,
        removed: 0,
        timedOut: false,
        fallback: false,
      });
      expect(Buffer.byteLength(report.content)).toBeLessThanOrEqual(ARTIFACT_LIMITS.contentBytes);
      const body = report.content.slice(0, report.content.lastIndexOf("## 출처"));
      expect(body.match(/[글문장이에요]/g)!.length).toBeGreaterThanOrEqual(30_000);
      for (const p of pages) expect(report.content).toContain(p.url);
      await expectPdfs(t, report, real);
    },
  );
});

/** A sub-researcher that takes a moment, then writes one verified note. */
function slowNotes(): FakeStep[] {
  return [
    { delayMs: 150 },
    { call: "web_fetch", input: { url: A.url } },
    {
      textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
    },
  ];
}

describe("깊이 조사: the 30-minute cap, stop and restart", () => {
  it("stops research at its budget and writes up what was verified (forced wrap-up, fake clock)", async () => {
    const clock = new ManualClock();
    // Sub-researchers write their note, then keep going until they are stopped.
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) ? [...slowNotes().slice(1), { gate: "never" }] : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    // Their notes are written (the fake's steps before the gate take a moment).
    await new Promise((r) => setTimeout(r, 300));
    expect(t.app.research!.get(job.id)!.deadlineAt).toBe(clock.now() + 30 * MIN);
    // Twenty minutes on: the research budget is over — the sub-researchers are stopped, the writer starts.
    clock.advance(20 * MIN);
    const done = await statusIs(t.app, job.id, "done");
    const result = JSON.parse(done.result!) as { timedOut: boolean; fallback: boolean };
    expect(result).toMatchObject({ timedOut: true, fallback: false });
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.questions.map((q) => q.status)).toEqual(["capped", "capped"]);
    const content = t.app.artifacts!.version(view.result!.artifactId, 1)!.content;
    expect(content).toContain("30분 시간 상한에 걸려 일부만 조사했어요");
    expect(t.fake.closed).toBe(t.fake.opened);
  });

  it("never passes the cap: a writer that does not finish is cut, the verified passages are the report", async () => {
    const clock = new ManualClock();
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.writer)
        ? [{ text: "## 요약\n\n쓰는 중" }, { gate: "never" }]
        : x.startsWith(TURN_MARK.subagent)
          ? slowNotes()
          : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const approvedAt = clock.now();
    await statusIs(t.app, job.id, "writing");
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    // The writer's own limit (8 minutes) ends it before the cap; the job is done within 30 minutes of approval.
    clock.advance(8 * MIN);
    const done = await statusIs(t.app, job.id, "done");
    expect(done.endedAt! - approvedAt).toBeLessThanOrEqual(30 * MIN);
    const result = JSON.parse(done.result!) as { timedOut: boolean; fallback: boolean; removed: number };
    expect(result).toMatchObject({ timedOut: true, fallback: true });
    const content = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    // The fallback lists the verified passages as written (as code: nothing in them read as Markdown).
    expect(content).toContain(`\`${RESEARCH_FIXTURE.memory}\``);
    expect(content).not.toMatch(/[\u2060\u200B-\u200D\uFEFF]/);
    expect(content).toContain("확인된 원문 구절을 하위 질문별로 그대로 정리했어요");
    expect(content).not.toContain("쓰는 중");
    // C4 (#242): no 요약 section in the fallback — the card's message is its first line alone: one text part (no
    // preview, no notice) between the card and the report.
    const card = t.app.conversations!.messageById(done.messageId)!.parts as MessagePart[];
    expect(card.map((p) => p.type)).toEqual(["research", "text", "artifact_ref"]);
    expect(card[1]).not.toHaveProperty("plain");
    expect((card[1] as { text: string }).text).toMatch(/^\*\*깊이 조사 보고서\*\*를 만들었어요 — [^\n]+$/);
  });

  it("stopped while the report is written: no report, no card of one (#386 C16)", async () => {
    const script = scripted((x) => (x.startsWith(TURN_MARK.writer) ? [{ gate: "never" }] : undefined));
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer's step");
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(ResearchJob.parse(r.json()).status).toBe("stopped");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)!.status).toBe("stopped");
    expectNoReport(t, conversationId, job.messageId);
  });

  it("stops at the owner's 중지: every step ends, research_failed says so", async () => {
    const script = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "never" }] : undefined));
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(ResearchJob.parse(r.json()).status).toBe("stopped");
    await until(() => t.counting.active === 0, "the sub-researchers to stop");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)!.status).toBe("stopped");
    expect(t.fake.closed).toBe(t.fake.opened);
    const inbox = t.app.notifications!.list(t.f.users.owner.id).items;
    expect(inbox.map((n) => [n.kind, n.body])).toEqual([
      ["research_failed", "깊이 조사를 마치지 못했어요: 10월 반도체 수출 조사 — 중지했어요"],
    ]);
  });

  it("resumes after a restart from its checkpoint: a finished sub-question is not asked again", async () => {
    const db = createTestDb();
    const holdSecond = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "restart-hold" }] : undefined,
    );
    const t1 = await start({ db, script: holdSecond });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "the first sub-question",
    );
    await t1.app.close();
    expect(t1.app.research!.get(job.id)!.status).toBe("researching");

    const t2 = await start({ db, family: false });
    const done = await statusIs(t2.app, job.id, "done");
    const asked = t2.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.subagent) && !x.includes(RETRY_MARK),
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("수출 증가의 배경");
    expect(JSON.parse(done.result!)).toMatchObject({ timedOut: false });
  });

  it("asks for the outline once per job: a restart while writing uses the checkpoint's (#233)", async () => {
    const db = createTestDb();
    const holdWriter = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-restart-hold" }] : undefined,
    );
    const t1 = await start({ db, script: holdWriter });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    // Kept keyless (review 17): the stored rows' masking never meets an object key.
    expect(t1.app.research!.get(job.id)!.state).toContain('"outline":[["요약"');
    await t1.app.close();
    expect(t1.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);

    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(0);
    const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약"');
  });

  it("masks a checkpoint's outline with the secrets known now when it resumes (#233 review 16)", async () => {
    const db = createTestDb();
    const token = `resume-${crypto.randomBytes(12).toString("base64url")}`;
    const ids = (x: string) => [...x.matchAll(/^\{"note":"([^"]+)"/gm)].map((m) => m[1]);
    const first = scripted((x) =>
      x.startsWith(TURN_MARK.writer)
        ? [{ gate: "outline-mask-hold" }]
        : x.startsWith(TURN_MARK.outline)
          ? [
              {
                text: JSON.stringify({
                  sections: [
                    { heading: `요약 ${token}`, notes: ids(x) },
                    { heading: "시사점", notes: ids(x) },
                  ],
                }),
              },
            ]
          : undefined,
    );
    const t1 = await start({ db, script: first });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    // Registered while the server was down: the checkpoint still holds it, the resumed writer never sees it.
    expect(t1.app.research!.get(job.id)!.state).toContain(token);
    knownSecrets.add(token);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약 [숨김]"');
    expect(writer).not.toContain(token);
  });

  it("masks outline fields one by one: a secret like `sections…` never breaks the outline (#233 review 16)", async () => {
    knownSecrets.add("sections-testfixture");
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done", "failed");
    expect(done.status).toBe("done");
    expect(t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).toContain('{"heading":"요약"');
  });

  it("keeps the outline across a restart with a `sections…` secret registered (#233 review 17)", async () => {
    knownSecrets.add("sections-testfixture");
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-keys-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(0);
    const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약"');
    expect(writer).toContain('{"heading":"시사점"');
  });

  it("asks again when the stored outline cannot be read (#233 review 17)", async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-shape-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    // A masked key (as an older checkpoint's shape would be): not readable.
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const st = JSON.parse(row.state) as Record<string, unknown>;
    st.outline = { "[숨김]": [] };
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(st), job.id);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);
    expect(t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).toContain('{"heading":"요약"');
  });

  it("masks the question and the notes with the secrets known now in both turns after a restart (#233 review 17)", async () => {
    const db = createTestDb();
    const token = `note-${crypto.randomBytes(12).toString("base64url")}`;
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline)
        ? [{ gate: "mask-turns-hold" }]
        : x.startsWith(TURN_MARK.subagent)
          ? [
              { call: "web_fetch", input: { url: A.url } },
              {
                textRefs: `NOTE ${JSON.stringify({ claim: `메모리 ${token}`, sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
              },
            ]
          : undefined,
    );
    const t1 = await start({ db, script });
    const { job } = await begin(t1, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.outline)), "the outline");
    await t1.app.close();
    expect(t1.app.research!.get(job.id)!.state).toContain(token);
    knownSecrets.add(token);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    const turns = t2.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.outline) || x.startsWith(TURN_MARK.writer),
    );
    expect(turns).toHaveLength(2);
    for (const x of turns) expect(x).not.toContain(token);
    expect(turns[1]).toContain("메모리 [숨김]");
  });

  it("masks the writer's turn with a secret registered while the outline step runs (#233 review 18)", async () => {
    const token = `during-${crypto.randomBytes(12).toString("base64url")}`;
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline)
        ? [{ gate: "outline-during-hold" }, ...(researchSteps(x) ?? [])]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.outline)), "the outline");
    knownSecrets.add(token);
    releaseGate("outline-during-hold");
    await statusIs(t.app, job.id, "done");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain(token);
    expect(writer).toContain("[숨김]");
  });

  for (const [what, value] of [
    ["an empty outline", []],
    [
      "an outline whose notes are not this job's",
      [
        ["요약", "", "", ["zz-1"]],
        ["시사점", "", "", ["zz-2"]],
      ],
    ],
  ] as const)
    it(`asks again when the stored outline no longer fits: ${what} (#233 review 18)`, async () => {
      const db = createTestDb();
      const hold = scripted((x) =>
        x.startsWith(TURN_MARK.writer) ? [{ gate: `outline-fit-hold-${what}` }] : undefined,
      );
      const t1 = await start({ db, script: hold });
      const { job } = await begin(t1);
      await statusIs(t1.app, job.id, "awaiting_approval");
      await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
      await t1.app.close();
      const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
        state: string;
      };
      const st = JSON.parse(row.state) as Record<string, unknown>;
      st.outline = value;
      db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(st), job.id);
      const t2 = await start({ db, family: false });
      await statusIs(t2.app, job.id, "done");
      expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);
      expect(t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).toContain('{"heading":"요약"');
    });

  it("asks no outline again when the checkpoint says it gave none (#233 review 18)", async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "outline-null-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    await t1.app.close();
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const st = JSON.parse(row.state) as Record<string, unknown>;
    st.outline = null;
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(st), job.id);
    const t2 = await start({ db, family: false });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(0);
    expect(t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))).not.toContain("개요 (");
  });

  it("builds each turn when it is sent: a secret registered while the session starts never reaches it (#233 review 19)", async () => {
    const token = `starting-${crypto.randomBytes(12).toString("base64url")}`;
    const t = await start();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let waiting = 0;
    // The writer's and the outline's sessions are slow to start.
    t.counting.beforeStart = async (ctx) => {
      if (/보고서 작성자|보고서의 \*\*개요\*\*|개요\*\*만/.test(ctx.systemPrompt)) {
        waiting++;
        await held;
      }
    };
    const { job } = await begin(t, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => waiting > 0, "a session starting");
    knownSecrets.add(token);
    release();
    await statusIs(t.app, job.id, "done");
    const turns = t.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.outline) || x.startsWith(TURN_MARK.writer),
    );
    expect(turns).toHaveLength(2);
    for (const x of turns) expect(x).not.toContain(token);
  });

  it("builds the writer's turn when it is sent: a secret registered while only its session starts is masked (#233 review 20)", async () => {
    const token = `writer-start-${crypto.randomBytes(12).toString("base64url")}`;
    const t = await start();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let waiting = false;
    // Only the writer's session is slow to start — the outline's turn has been sent already.
    t.counting.beforeStart = async (ctx) => {
      if (/보고서 작성자/.test(ctx.systemPrompt)) {
        waiting = true;
        await held;
      }
    };
    const { job } = await begin(t, `10월 반도체 수출을 깊이 조사해 줘 ${token}`);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => waiting, "the writer's session starting");
    // The outline was asked before the secret was known: its turn has the token (so this is the writer's own case).
    expect(t.counting.turns.find((x) => x.startsWith(TURN_MARK.outline))).toContain(token);
    knownSecrets.add(token);
    release();
    await statusIs(t.app, job.id, "done");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain(token);
    expect(writer).toContain("[숨김]");
  });

  it("gives the writer the outline through the known secrets, as the checkpoint stores it (#233 review 15)", async () => {
    const secret = `outline-${crypto.randomBytes(12).toString("base64url")}`;
    knownSecrets.add(secret);
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline)
        ? [
            {
              textRefs: JSON.stringify({
                sections: [
                  {
                    heading: `요약 ${secret}`,
                    notes: [...x.matchAll(/^\{"note":"([^"]+)"/gm)].map((m) => m[1]),
                  },
                  { heading: "시사점", notes: [...x.matchAll(/^\{"note":"([^"]+)"/gm)].map((m) => m[1]) },
                ],
              }),
            },
          ]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).toContain('{"heading":"요약 [숨김]"');
    expect(writer).not.toContain(secret);
    expect(t.app.research!.get(job.id)!.state).not.toContain(secret);
  });

  it("goes on to the writer when the outline's checkpoint is not saved, and finishes (#233 review 15)", async () => {
    const t = await start();
    const store = (t.app.research as unknown as { deps: { store: { update: (...a: unknown[]) => boolean } } })
      .deps.store;
    // One write fails: the outline's checkpoint (the database busy for a moment).
    const update = store.update.bind(store);
    let failed = 0;
    store.update = (...a: unknown[]) => {
      const patch = a[1] as { state?: { outline?: unknown } };
      if (!failed && patch.state?.outline !== undefined) {
        failed++;
        throw new Error("database busy");
      }
      return update(...a);
    };
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    expect(failed).toBe(1);
    expect(t.counting.turns.filter((x) => x.startsWith(TURN_MARK.outline))).toHaveLength(1);
    const writer = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.writer));
    expect(writer).toHaveLength(1);
    expect(writer[0]).toContain('{"heading":"요약"');
    expect(JSON.parse(done.result!)).toMatchObject({ fallback: false, citations: 2 });
  });

  it("past its deadline after a restart, the job is written up from what was verified", async () => {
    const db = createTestDb();
    const clock = new ManualClock();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "late-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold, clock });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "the first sub-question",
    );
    await t1.app.close();
    // The server was down for 40 minutes.
    clock.advance(40 * MIN);
    const t2 = await start({ db, family: false, clock });
    const done = await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns).toHaveLength(0);
    expect(JSON.parse(done.result!)).toMatchObject({ timedOut: true, fallback: true });
  });
});

describe("깊이 조사: notifications, Codex conversations and permissions", () => {
  it("keeps the push for after quiet hours, and honours the per-kind switches", async () => {
    const noon = Date.UTC(2026, 10, 19, 3, 0, 0); // 12:00 in Seoul
    const t = await start({ notificationsNow: () => noon });
    const quiet = await t.api(t.f.cookies.owner, "PUT", "/api/notifications/prefs", {
      quietStart: "11:00",
      quietEnd: "13:00",
      timeZone: "Asia/Seoul",
    });
    expect(quiet.statusCode, quiet.body).toBe(200);
    const one = await begin(t);
    await statusIs(t.app, one.job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${one.job.id}/approve`, {});
    await statusIs(t.app, one.job.id, "done");
    const held = t.db.$client
      .prepare("select kind, push_state as s from notifications where user_id = ?")
      .all(t.f.users.owner.id);
    expect(held).toEqual([{ kind: "research_done", s: "held" }]);
    // 완료 off: nothing for the next job (실패 still on).
    const off = await t.api(t.f.cookies.owner, "PUT", "/api/notifications/prefs", { researchDone: false });
    expect(off.json()).toMatchObject({ researchDone: false, researchFailed: true });
    const two = await begin(t);
    await statusIs(t.app, two.job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${two.job.id}/approve`, {});
    await statusIs(t.app, two.job.id, "done");
    expect(t.app.notifications!.list(t.f.users.owner.id).items).toHaveLength(1);
  });

  it("composes the notifications from a title line only", () => {
    const done = compose({ kind: "research_done", topic: "x".repeat(200), url: "/c/1#m-2" });
    expect(done.body).toBe(`깊이 조사가 끝났어요: ${"x".repeat(29)}…`);
    const failed = compose({
      kind: "research_failed",
      topic: "주제\n둘째 줄",
      reason: "중지했어요",
      url: "//evil",
    });
    expect(failed).toMatchObject({
      body: "깊이 조사를 마치지 못했어요: 주제 둘째 줄 — 중지했어요",
      url: "/",
    });
  });

  it("is for Claude conversations only (a Codex conversation is refused)", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    t.app.conversations!.setSettings(c.id, {
      runtime: "codex",
      model: "fake-large",
      effort: null,
      useShared: false,
    });
    const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/research`, {
      text: "조사해 줘",
    });
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_claude_only" });
    expect(t.app.conversations!.messages(c.id, { limit: 10 })).toHaveLength(0);
  });

  it("is for youth accounts too (the Claude backend), one job at a time per user, no quota", async () => {
    const t = await start({
      script: scripted((x) => (x.startsWith(TURN_MARK.plan) ? [{ gate: "plan-hold" }] : undefined)),
    });
    t.app.users!.setYouth(t.f.users.owner.id, true);
    const { job } = await begin(t);
    const second = t.app.conversations!.create(t.f.users.owner.id);
    const busy = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${second.id}/research`, {
      text: "또",
    });
    expect(busy.statusCode).toBe(409);
    expect(busy.json()).toEqual({ error: "research_busy" });
    // The youth guideline goes to every step.
    await until(() => t.fake.systemPrompts.length > 0, "the plan step");
    expect(t.fake.systemPrompts[0]).toContain("청소년");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`);
    await t.app.research!.idle();
    const next = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${second.id}/research`, {
      text: "또",
    });
    expect(next.statusCode, next.body).toBe(201);
  });

  it("lets a shared viewer read the card but not start, approve or stop", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    shareWithShared(t.f, conversationId);
    await statusIs(t.app, job.id, "awaiting_approval");
    const seen = await t.api(t.f.cookies.shared, "GET", `/api/research/${job.id}`);
    expect(seen.statusCode).toBe(200);
    expect(ResearchJob.parse(seen.json()).owned).toBe(false);
    for (const a of ["approve", "cancel", "stop"]) {
      const r = await t.api(t.f.cookies.shared, "POST", `/api/research/${job.id}/${a}`, {});
      expect(r.statusCode, a).toBe(403);
    }
    const s = await t.api(t.f.cookies.shared, "POST", `/api/conversations/${conversationId}/research`, {
      text: "x",
    });
    expect(s.statusCode).toBe(403);
    expect((await t.api(t.f.cookies.stranger, "GET", `/api/research/${job.id}`)).statusCode).toBe(403);
    expect(t.app.research!.get(job.id)!.status).toBe("awaiting_approval");
  });

  it("stops when its conversation is deleted", async () => {
    const script = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "never" }] : undefined));
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    t.app.conversations!.delete(conversationId);
    await until(() => t.counting.active === 0, "the sub-researchers to stop");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)).toBeUndefined();
  });
});

/** A runtime that never stops a writer's turn, nor closes its session, until `release()` (#212 review 1). */
class Hanging extends Counting {
  private releases: (() => void)[] = [];
  private released = false;
  release() {
    this.released = true;
    for (const r of this.releases.splice(0)) r();
  }
  override async start(ctx: StartContext): Promise<RuntimeSession> {
    const s = await super.start(ctx);
    if (!ctx.systemPrompt.includes("보고서 작성자")) return s;
    const hang = () => new Promise<void>((r) => (this.released ? r() : this.releases.push(r)));
    return {
      ...s,
      close: async () => {
        await hang();
        await s.close();
      },
      turn: (input) => {
        this.turns.push(input.text);
        return {
          events: (async function* (): AsyncGenerator<RuntimeEvent> {
            await hang();
            yield* [];
          })(),
          interrupt: async () => {},
        };
      },
    };
  }
}

describe("깊이 조사: review 1 (#212)", () => {
  it("a step that does not stop never holds the job past its cap: the writer is cut, the report is the passages", async () => {
    const clock = new ManualClock();
    const db = createTestDb();
    const hanging = new Hanging(
      new FakeRuntime({
        runTools: true,
        script: scripted((x) => (x.startsWith(TURN_MARK.subagent) ? slowNotes() : undefined)),
      }),
    );
    const runtimes = new RuntimeRegistry();
    runtimes.register(hanging);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
      db,
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      web: { worker: fixtureWebWorker(), fetchProxy: stubProxy as never, providers: ["duckduckgo"] },
      mcp: { skills: [SELFTEST_SKILL], egress: () => stubProxy as never },
      research: { clock },
    });
    closers.push(() => app.close());
    closers.push(() => hanging.release());
    await app.ready();
    const f = await createFamily(app);
    const api = (method: "POST" | "GET", url: string, payload?: unknown) =>
      app.inject({
        method,
        url,
        headers: {
          host: "localhost:3000",
          cookie: f.cookies.owner,
          origin: "http://localhost:3000",
          [CSRF_HEADER]: "1",
          ...(payload === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      });
    const c = app.conversations!.create(f.users.owner.id);
    const r = await api("POST", `/api/conversations/${c.id}/research`, { text: "10월 반도체 수출" });
    const id = (r.json() as { job: { id: string } }).job.id;
    await statusIs(app, id, "awaiting_approval");
    await api("POST", `/api/research/${id}/approve`, {});
    const approvedAt = clock.now();
    await statusIs(app, id, "writing");
    await until(() => hanging.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    clock.advance(8 * MIN);
    const done = await statusIs(app, id, "done");
    expect(done.endedAt! - approvedAt).toBeLessThanOrEqual(30 * MIN);
    expect(JSON.parse(done.result!)).toMatchObject({ fallback: true, timedOut: true });
  });

  it("closes a step's session at its timeout, also when its events wait for that close (review 2)", async () => {
    const clock = new ManualClock();
    let closed = 0;
    const inner = new FakeRuntime({
      runTools: true,
      script: scripted((x) => (x.startsWith(TURN_MARK.subagent) ? slowNotes() : undefined)),
    });
    class ClosesOnly extends Counting {
      override async start(ctx: StartContext): Promise<RuntimeSession> {
        const s = await super.start(ctx);
        if (!ctx.systemPrompt.includes("보고서 작성자")) return s;
        let release!: () => void;
        const gone = new Promise<void>((r) => (release = r));
        return {
          ...s,
          close: async () => {
            closed++;
            release();
          },
          turn: (input) => {
            this.turns.push(input.text);
            return {
              events: (async function* (): AsyncGenerator<RuntimeEvent> {
                await gone;
                yield* [];
              })(),
              interrupt: async () => {},
            };
          },
        };
      }
    }
    const adapter = new ClosesOnly(inner);
    const runtimes = new RuntimeRegistry();
    runtimes.register(adapter);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
      db: createTestDb(),
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      web: { worker: fixtureWebWorker(), fetchProxy: stubProxy as never, providers: ["duckduckgo"] },
      mcp: { skills: [SELFTEST_SKILL], egress: () => stubProxy as never },
      research: { clock },
    });
    closers.push(() => app.close());
    await app.ready();
    const f = await createFamily(app);
    const c = app.conversations!.create(f.users.owner.id);
    const job = app.research!.start({
      conversationId: c.id,
      userId: f.users.owner.id,
      text: "10월 반도체 수출",
    }).row;
    await statusIs(app, job.id, "awaiting_approval");
    app.research!.approve(job.id, f.users.owner.id);
    await until(() => adapter.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    clock.advance(8 * MIN);
    await statusIs(app, job.id, "done");
    expect(closed).toBe(1);
  });

  it("opens no further Claude step once the conversation is switched to Codex mid-run (review 2)", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) ? [{ gate: "switch-hold" }] : undefined,
    );
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const subQuestions = Array.from({ length: 4 }, (_, i) => ({ question: `측면 ${i + 1}`, scope: "web" }));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, { subQuestions });
    await until(() => t.counting.active === 3, "three running sub-researchers");
    t.app.conversations!.setSettings(conversationId, {
      runtime: "codex",
      model: "fake-large",
      effort: null,
      useShared: false,
    });
    // The running ones finish; no fourth sub-researcher, no reflection, no writer.
    releaseGate("switch-hold");
    const failed = await statusIs(t.app, job.id, "failed");
    expect(failed.errorCode).toBe("runtime_changed");
    const asked = t.counting.turns.filter((x) => !x.startsWith(TURN_MARK.plan));
    expect(asked.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(3);
    expect(asked.filter((x) => !x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
  });

  it("keeps a sub-researcher to its own tools at our MCP server (a cite call is refused there)", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? [
            { call: "web_fetch", input: { url: A.url } },
            { call: "cite", input: { sourceId: "$0.sourceId", snippet: RESEARCH_FIXTURE.memory } },
            {
              textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
            },
          ]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const sub = t.db.$client
      .prepare("select count(*) as n from citations where run_id like ? and run_id not like ?")
      .get(`research:${job.id}:%`, `research:${job.id}:write%`) as { n: number };
    expect(sub.n).toBe(0);
  });

  it("refuses an approval or an answer after the conversation was switched to Codex, and ends a resumed job", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    t.app.conversations!.setSettings(conversationId, {
      runtime: "codex",
      model: "fake-large",
      effort: null,
      useShared: false,
    });
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_claude_only" });

    const db = createTestDb();
    const hold = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "codex-hold" }] : undefined));
    const t1 = await start({ db, script: hold });
    const two = await begin(t1);
    await statusIs(t1.app, two.job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${two.job.id}/approve`, {});
    await until(() => t1.counting.active === 2, "running sub-researchers");
    await t1.app.close();
    t1.app.conversations!.setSettings(two.conversationId, {
      runtime: "codex",
      model: "fake-large",
      effort: null,
      useShared: false,
    });
    const t2 = await start({ db, family: false });
    const failed = await statusIs(t2.app, two.job.id, "failed");
    expect(failed.errorCode).toBe("runtime_changed");
    expect(t2.counting.turns).toHaveLength(0);
  });

  it("counts what the writer wrote without a citation also when the report falls back to the passages", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ text: "근거 없는 문장이다. 이것도 근거가 없다." }] : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    // The fallback report numbers by source too: three passages of two pages (#233).
    expect(JSON.parse(done.result!)).toMatchObject({ fallback: true, removed: 2, citations: 2 });
    const fb = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    expect(fb).toMatch(/\n1\. \[[^\n]+\n {3}- `[^\n]+\n {3}- `[^\n]+\n2\. /);
    expect([...new Set([...fb.matchAll(/\[(\d)\]/g)].map((m) => m[1]))]).toEqual(["1", "2"]);
  });

  it("writes without an outline when the outline step gives nothing usable (#233)", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.outline) ? [{ text: "개요를 못 만들었어요." }] : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    expect(JSON.parse(done.result!)).toMatchObject({ fallback: false, removed: 2, citations: 2 });
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain("개요 (");
  });

  it("finishes once: a report this job already made is used again, not doubled", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    t.app.artifacts!.create(
      { userId: t.f.users.owner.id, conversationId, runId: `research:${job.id}` },
      { kind: "markdown", title: "이전", content: "이전 내용" },
    );
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    const mine = t.app.artifacts!.list(conversationId).filter((a) => a.runId === `research:${job.id}`);
    expect(mine).toHaveLength(1);
    expect(JSON.parse(done.result!)).toMatchObject({ artifactId: mine[0]!.id, version: 2 });
    expect(mine[0]!.kind).toBe("markdown");
    expect(t.app.artifacts!.versionInfos(mine[0]!.id).map((v) => v.report)).toEqual([true, true]);
  });

  it("shares the report with the card: live share, snapshot (only once the job ended) and a fork read its body", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    const share = (boundaryMessageId: string) =>
      t.api(t.f.cookies.owner, "POST", `/api/conversations/${conversationId}/shares`, {
        target: { audience: "users", userIds: [t.f.users.shared.id] },
        mode: "snapshot",
        boundaryMessageId,
      });
    const planned = await statusIs(t.app, job.id, "awaiting_approval");
    // The card still changes: no snapshot of it yet.
    const early = await share(planned.messageId);
    expect(early.statusCode).toBe(409);
    expect(early.json()).toEqual({ error: "share_run_in_progress" });
    shareWithShared(t.f, conversationId);
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    const { artifactId } = JSON.parse(done.result!) as { artifactId: string };
    const body = await t.api(t.f.cookies.shared, "GET", `/api/artifacts/${artifactId}/versions/1`);
    expect(body.statusCode, body.body).toBe(200);
    expect(body.body).toContain("10월 반도체 수출 조사");
    // The viewer sees the same report, in its frame (#386) — and no file of a version the share does not show.
    const shown = await t.api(t.f.cookies.shared, "GET", `/api/artifacts/${artifactId}`);
    expect((shown.json() as ArtifactDetail).versions).toEqual([
      expect.objectContaining({ version: 1, report: true }),
    ]);
    const file = (v: number, cookie = t.f.cookies.shared) =>
      t.api(cookie, "GET", `/a/${artifactId}/v/${v}/download?format=html`);
    expect((await file(1)).body).toContain('<article class="md report">');
    t.app.artifacts!.update(
      { userId: t.f.users.owner.id, conversationId, runId: crypto.randomUUID() },
      artifactId,
      { content: "공유에 없는 버전" },
    );
    expect((await file(2, t.f.cookies.owner)).statusCode).toBe(200);
    expect((await file(2)).statusCode).toBe(403);
    const snap = await share(done.messageId);
    expect(snap.statusCode, snap.body).toBe(201);
    const fork = await t.api(
      t.f.cookies.shared,
      "POST",
      `/api/shares/${(snap.json() as { id: string }).id}/fork`,
      {},
    );
    expect(fork.statusCode, fork.body).toBe(201);
    const forked = (fork.json() as { conversation: { id: string } }).conversation.id;
    const list = (
      await t.api(t.f.cookies.shared, "GET", `/api/conversations/${forked}/artifacts`)
    ).json() as {
      items: { id: string }[];
    };
    expect(list.items).toHaveLength(1);
    const copy = await t.api(t.f.cookies.shared, "GET", `/api/artifacts/${list.items[0]!.id}/versions/1`);
    expect(copy.body).toContain("## 출처");
    // The copy (#386): the same text, a plain markdown artifact of the forker's — with the HTML file too.
    expect((copy.json() as { content: string }).content).toBe((body.json() as { content: string }).content);
    const own = (
      await t.api(t.f.cookies.shared, "GET", `/api/artifacts/${list.items[0]!.id}`)
    ).json() as ArtifactDetail;
    expect([own.kind, own.versions.map((v) => v.report)]).toEqual(["markdown", [undefined]]);
    const page = await t.api(t.f.cookies.shared, "GET", `/a/${list.items[0]!.id}/v/1/download?format=html`);
    expect(page.body).toContain('<article class="md">');
  });

  it("ends a card's open progress stream at shutdown", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const address = await t.app.listen({ port: 0, host: "127.0.0.1" });
    const res = await fetch(`${address}/api/research/${job.id}/events`, {
      headers: { cookie: t.f.cookies.owner, host: "localhost:3000" },
    });
    expect(res.status).toBe(200);
    const t0 = Date.now();
    await t.app.close();
    expect(Date.now() - t0).toBeLessThan(5000);
    await res.body?.cancel().catch(() => {});
  });

  it("refuses an unknown backend and a plan of fewer than two sub-questions", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c.id}/research`, {
      text: "조사",
      backend: "gemini",
    });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: "backend_unavailable" });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const one = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {
      subQuestions: [{ question: "하나만", scope: "web" }],
    });
    expect(one.statusCode).toBe(400);
  });

  it("counts a step's tool calls at our MCP server: only its tools, never past its budget", () => {
    const tokens = new McpTokens();
    tokens.issue({ userId: "u", conversationId: "c", runId: "r" }, 60_000, {
      tools: ["web_fetch"],
      maxCalls: 2,
    });
    expect(tokens.take("r", "cite")).toBe("tool_not_allowed");
    expect(tokens.take("r", "web_fetch")).toBeUndefined();
    expect(tokens.take("r", "web_fetch")).toBeUndefined();
    expect(tokens.take("r", "web_fetch")).toBe("tool_quota");
    // A run without limits (a chat answer) always may.
    tokens.issue({ userId: "u", conversationId: "c", runId: "chat" });
    expect(tokens.take("chat", "anything")).toBeUndefined();
    tokens.revokeRun("r");
    expect(tokens.wasRevoked("r")).toBe(true);
  });
});

/** Uploads a text file to the owner's conversation and waits for its extraction. */
async function uploadText(
  t: Awaited<ReturnType<typeof start>>,
  conversationId: string,
  name: string,
  text: string,
) {
  const up = await t.app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/files`,
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      [CSRF_HEADER]: "1",
      cookie: t.f.cookies.owner,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    payload: Buffer.from(text),
  });
  expect(up.statusCode, up.body).toBe(201);
  await t.app.fileExtracts!.idle();
  return (up.json() as { id: string }).id;
}

const filesPlan: FakeStep[] = [
  {
    text: JSON.stringify({
      title: "첨부 자료 조사",
      estimateMinutes: 3,
      subQuestions: [
        { question: "첨부 자료의 매출", scope: "files" },
        { question: "첨부 자료의 증가율", scope: "files" },
      ],
    }),
  },
];

describe("깊이 조사: review 3 (#212)", () => {
  it("gives the writer the search unit the passage was verified in, so file_cite lands on the same line", async () => {
    const LINE = "2026년 3분기 매출은 1,234억 원으로 전년보다 12% 늘었다.";
    const lines = ["실적 메모", LINE, ...Array.from({ length: 39 }, (_, i) => `채움 줄 ${i + 1}`), LINE];
    const at: { unit?: number } = {};
    const script = scripted((x) => {
      if (x.startsWith(TURN_MARK.plan)) return filesPlan;
      if (x.startsWith(TURN_MARK.subagent)) {
        const fileId = /\(fileId: ([^)]+)\)/.exec(x)![1]!;
        return [
          { text: `NOTE ${JSON.stringify({ claim: "매출", fileId, page: at.unit, quote: LINE })}\nDONE` },
        ];
      }
      return undefined;
    });
    const t = await start({ script, dataDir: path.join(tmp(), "data") });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const fileId = await uploadText(t, c.id, "실적.txt", lines.join("\n") + "\n");
    // The unit holding line 42 (a TXT unit spans several lines: its number is not 42).
    const seg = t.app.fileExtracts!.segments(fileId).find((s) => s.text.includes(`채움 줄 39\n${LINE}`));
    at.unit = seg!.unit;
    const { job } = await begin(t, "첨부한 실적 메모를 조사해 줘", { fileIds: [fileId] }, c.id);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const cited = t.db.$client
      .prepare("select locator from citations where run_id like ? and file_id = ? and status = 'verified'")
      .all(`research:${job.id}:write%`, fileId) as { locator: string }[];
    expect(cited.length).toBeGreaterThan(0);
    for (const r of cited) expect((JSON.parse(r.locator) as { line?: number }).line).toBe(42);
  });

  it("keeps an old checkpoint's queued gap question within the approved files (no web tool)", async () => {
    const db = createTestDb();
    const dataDir = path.join(tmp(), "data");
    const hold = scripted((x) => {
      if (x.startsWith(TURN_MARK.plan)) return filesPlan;
      if (x.startsWith(TURN_MARK.subagent)) return [{ gate: "old-checkpoint" }];
      return undefined;
    });
    const t1 = await start({ db, script: hold, dataDir });
    const c = t1.app.conversations!.create(t1.f.users.owner.id);
    const fileId = await uploadText(t1, c.id, "실적.txt", "실적 메모\n매출이 늘었다는 메모다.\n");
    const { job } = await begin(t1, "첨부한 실적 메모를 조사해 줘", { fileIds: [fileId] }, c.id);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.active === 2, "running sub-researchers");
    await t1.app.close();
    // As a checkpoint from before the approved scopes were kept: none recorded, a web gap question queued.
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as Record<string, unknown> & { questions: Record<string, unknown>[] };
    delete state.scopes;
    state.round = 1;
    state.reflected = 0;
    state.questions.push({
      id: "r1q1",
      question: "웹에서 업계 전망",
      scope: "web",
      round: 1,
      status: "waiting",
      sources: 0,
      found: [],
      dropped: 0,
    });
    // …and web questions it had finished without a note (review #237 1차): their automatic retry stays in the files.
    for (const status of ["done", "capped"])
      state.questions.push({
        id: `r1q${status}`,
        question: `웹에서 ${status}`,
        scope: "web",
        round: 1,
        status,
        sources: 0,
        found: [],
        dropped: 0,
      });
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(state), job.id);
    const t2 = await start({ db, family: false, dataDir });
    await statusIs(t2.app, job.id, "done", "failed");
    // The finished web questions were retried — within the files.
    const retried = t2.counting.turns.filter((x) => x.includes(RETRY_MARK) && /웹에서 (done|capped)/.test(x));
    expect(retried).toHaveLength(2);
    for (const x of retried) expect(x).toContain("범위: 첨부 파일만");
    expect(t2.fake.contexts.flatMap((x) => x.tools).filter((x) => x.startsWith("web_"))).toEqual([]);
    expect(sourcesOf(db, c.id)).toBe(0);
  });
});

describe("깊이 조사: fewer gaps — note repair and the automatic retry (#234)", () => {
  const notes = (...n: { claim: string; ref: string; quote: string }[]) =>
    n.map((x) => `NOTE ${JSON.stringify({ claim: x.claim, sourceId: x.ref, quote: x.quote })}`).join("\n") +
    "\nDONE";
  const stateOf = (t: Awaited<ReturnType<typeof start>>, id: string) =>
    JSON.parse(t.app.research!.get(id)!.state) as {
      questions: {
        id: string;
        question: string;
        retried?: boolean;
        unverified?: { key: string; claim: string }[];
        found: { quote: string; sourceId?: string; sourceType?: string }[];
      }[];
    };

  it("a quote that does not match exactly is never rewritten: dropped, its claim only a hint for the retry", async () => {
    const formOnly =
      "“산업통상자원부는 10일 10 월 반도체 수출이 전년 같은 달보다 32% 늘어난 142억 달러로 집계됐다고 밝혔다”";
    const retries: string[] = [];
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /증가율/.test(x))) return undefined;
      if (x.includes(RETRY_MARK)) {
        retries.push(x);
        return [{ text: "DONE" }];
      }
      return [
        { call: "web_fetch", input: { url: A.url } },
        { call: "web_fetch", input: { url: FIXTURE_PAGES[1]!.url } },
        {
          textRefs: notes(
            // Only a space differs (review #237 4차: still never rewritten — correctness before recall).
            { claim: "산업부는 32% 증가로 발표했다", ref: "{{$0.sourceId}}", quote: formOnly },
            { claim: "통계는 28%다", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.stats },
            { claim: "수출이 50% 늘었다", ref: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.wrong },
          ),
        },
      ];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const q1 = stateOf(t, job.id).questions[0]!;
    expect(q1.found.map((n) => n.quote)).toEqual([RESEARCH_FIXTURE.stats]);
    expect(q1.unverified?.map((c) => c.claim)).toEqual(["산업부는 32% 증가로 발표했다", "수출이 50% 늘었다"]);
    expect(q1.found[0]!.sourceType).toBe("other");
    // One source left: retried, and told which claims failed.
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("산업부는 32% 증가로 발표했다");
    expect(retries[0]).toContain("서버는 구절을 고쳐 주지 않는다");
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    expect(writer).not.toContain("산업부는 32% 증가로 발표했다");
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(end.questions[0]).toEqual(
      expect.objectContaining({ notes: 1, dropped: 2, sources: 1, status: "done" }),
    );
    // The server-only bookkeeping is not part of the API's job — in the raw answer, before any schema parse.
    const raw = (await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json() as {
      questions: Record<string, unknown>[];
    };
    for (const q of raw.questions)
      expect(Object.keys(q).sort()).toEqual(
        // (`activity`: the live line, #232 — null once the question is not running.)
        ["activity", "dropped", "id", "notes", "question", "round", "scope", "sources", "status"].sort(),
      );
  });

  it("a sub-question with one source (or none) is researched once more with rewritten queries; its notes are kept", async () => {
    const [, B] = FIXTURE_PAGES as [unknown, { url: string }];
    const retries: string[] = [];
    const script = scripted((x) => {
      if (!x.startsWith(TURN_MARK.subagent) || !/배경/.test(x)) return undefined;
      if (!x.includes(RETRY_MARK))
        return [
          { call: "web_fetch", input: { url: A.url } },
          {
            textRefs: notes(
              {
                claim: "메모리 가격 회복이 이끌었다",
                ref: "{{$0.sourceId}}",
                quote: RESEARCH_FIXTURE.memory,
              },
              {
                claim: "미국 수출 비중이 가장 컸다",
                ref: "{{$0.sourceId}}",
                quote: "미국 수출 비중이 가장 컸다",
              },
            ),
          },
        ];
      retries.push(x);
      return [
        { call: "web_fetch", input: { url: B.url } },
        { call: "web_fetch", input: { url: A.url } },
        {
          textRefs: notes(
            // Already kept from the first run: not counted twice.
            { claim: "메모리 가격 회복이 이끌었다", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.memory },
            {
              claim: "기준 차이가 있다",
              ref: "{{$0.sourceId}}",
              quote: "이는 선적 기준과 통관 기준의 차이 때문이다.",
            },
          ),
        },
      ];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    // Once, for the weak one only (the growth question rests on two pages); told what failed and what it has.
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("미국 수출 비중이 가장 컸다");
    expect(retries[0]).toContain("다른 검색어");
    expect(retries[0]).toContain(RESEARCH_FIXTURE.memory);
    const subs = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent));
    expect(subs.filter((x) => x.includes(RETRY_MARK))).toHaveLength(1);
    const q2 = stateOf(t, job.id).questions[1]!;
    expect(q2.retried).toBe(true);
    expect(q2.found.map((n) => n.quote)).toEqual([
      RESEARCH_FIXTURE.memory,
      "이는 선적 기준과 통관 기준의 차이 때문이다.",
    ]);
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    // The background question: one note dropped by the check, and the retry's repeat of a kept one left out by the
    // merge (#232: both are 제외).
    expect(end.questions.map((q) => [q.status, q.notes, q.sources, q.dropped])).toEqual([
      ["done", 2, 2, 1],
      ["done", 2, 2, 2],
    ]);
    // Raw API answer (no schema parse): the retry's bookkeeping and the notes stay on the server.
    const raw = JSON.stringify((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    for (const k of ["retried", "unverified", "failure", "skipped", "found", "claimKey"])
      expect(raw).not.toContain(`"${k}"`);
    expect(raw).not.toContain("미국 수출 비중이 가장 컸다");
    // The lead's reflection saw the claims that could not be verified.
    const reflect = t.counting.turns.find((x) => x.startsWith(TURN_MARK.reflect))!;
    expect(reflect).toContain("원문에서 확인하지 못해 뺀 주장");
  });

  it("no retry when a round no longer fits in the research time", async () => {
    const t = await start({ limits: { minRoundMs: 21 * MIN } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const subs = t.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent));
    expect(subs).toHaveLength(2);
    expect(subs.some((x) => x.includes(RETRY_MARK))).toBe(false);
  });
  it("a claim whose quote differs from the page in any way never stands: not in the notes, the writer or the report", async () => {
    const page: FixturePage = {
      url: "https://fixture.agentlee.test/gov/policy.html",
      title: "정책 발표",
      site: "정부 누리집",
      text: [
        "정부는 내년부터 지원금을 지급하지 않는다고 밝혔다.",
        "부산시는 2026년 예산을 늘린다고 밝혔다.",
        "수출은 전년보다 −5% 줄었다.",
        "원고가 피고를 먼저 고소했다.",
        "이 상품의 가격은 $50 이상이다.",
        "올해 지원 기준은 소득 < 500만원이다.",
        "이 기체의 성분은 CO 라고 밝혔다.",
        "We agreed to resign today.",
        "선수들의 출발 순서는 1 2 12 순이다.",
        "허용 길이는 3.5미터이다.",
        "수식의 조건은 x! = y 이다.",
        "The selector is .menu .item in this stylesheet.",
        "표시 가격은 50 이상이다.",
        "측정값은 기준값 50 부근이다.",
      ].join("\n"),
    };
    // Review #237 1–4차: each was once "repaired" to the page's sentence and kept with the model's altered claim; a
    // quote is now never rewritten.
    const inverted = [
      { claim: "정부는 내년부터 지원금을 지급한다", quote: "정부는 내년부터 지원금을 지급한다고 밝혔다" },
      { claim: "서울시는 2026년 예산을 늘린다", quote: "서울시는 2026년 예산을 늘린다고 밝혔다" },
      { claim: "수출은 전년보다 5% 늘었다", quote: "수출은 전년보다 +5% 줄었다" },
      { claim: "피고가 원고를 먼저 고소했다", quote: "원고를 피고가 먼저 고소했다" },
      { claim: "가격은 €50 이상이다", quote: "이 상품의 가격은 €50 이상이다" },
      { claim: "소득 500만원 초과가 지원 대상이다", quote: "올해 지원 기준은 소득 > 500만원이다" },
      { claim: "성분은 코발트(Co)다", quote: "이 기체의 성분은 Co 라고 밝혔다" },
      { claim: "They agreed to sign again today", quote: "We agreed to re-sign today" },
      // Review #237 3차.
      { claim: "12번 선수가 먼저 출발한다", quote: "선수들의 출발 순서는 12 1 2 순이다" },
      { claim: "허용 길이는 3에서 5미터다", quote: "허용 길이는 3…5미터이다" },
      { claim: "x와 y는 달라야 한다", quote: "수식의 조건은 x != y 이다" },
      { claim: "두 클래스가 모두 있어야 적용된다", quote: "The selector is .menu.item in this stylesheet" },
      { claim: "표시 가격은 ₹50 이상이다", quote: "표시 가격은 50이상이다" },
      { claim: "측정값은 ≠ 50 이다", quote: "측정값은 기준값 50부근이다" },
    ];
    // Twelve notes a run at most: the first eight in the first run, the rest in the (one-source) retry.
    const script = scripted((x) => {
      if (!x.startsWith(TURN_MARK.subagent) || !/배경/.test(x)) return undefined;
      const mine = x.includes(RETRY_MARK) ? inverted.slice(8) : inverted.slice(0, 8);
      return [
        { call: "web_fetch", input: { url: page.url } },
        { call: "web_fetch", input: { url: A.url } },
        {
          textRefs: notes(
            { claim: "메모리 가격 회복이 이끌었다", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.memory },
            ...mine.map((n) => ({ ...n, ref: "{{$0.sourceId}}" })),
          ),
        },
      ];
    });
    const t = await start({ script, pages: [page] });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const done = await statusIs(t.app, job.id, "done");
    const q2 = stateOf(t, job.id).questions[1]!;
    expect(q2.found.map((n) => n.quote)).toEqual([RESEARCH_FIXTURE.memory]);
    // The first five (the kept list's cap); none of the eight reached the notes, the writer or the report.
    expect(q2.unverified?.map((c) => c.claim)).toEqual(inverted.slice(0, 5).map((n) => n.claim));
    const writer = t.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
    const content = t.app.artifacts!.version(JSON.parse(done.result!).artifactId, 1)!.content;
    for (const n of inverted) {
      expect(writer).not.toContain(n.claim);
      expect(content).not.toContain(n.claim);
      expect(content).not.toContain(n.quote);
    }
  });

  it("a retry that finds nothing keeps the claims that failed; the lead sees them", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && /배경/.test(x) && !x.includes(RETRY_MARK)
        ? [
            { call: "web_fetch", input: { url: A.url } },
            {
              textRefs: notes({
                claim: "미국 수출 비중이 가장 컸다",
                ref: "{{$0.sourceId}}",
                quote: "미국 수출 비중이 가장 컸다",
              }),
            },
          ]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect(stateOf(t, job.id).questions[1]!.unverified?.map((c) => c.claim)).toEqual([
      "미국 수출 비중이 가장 컸다",
    ]);
    const reflect = t.counting.turns.find((x) => x.startsWith(TURN_MARK.reflect))!;
    expect(reflect).toContain("미국 수출 비중이 가장 컸다");
  });

  it("no verified note but claims that failed: the lead's gap question to check them is added and run", async () => {
    const gapRuns: string[] = [];
    const script = scripted((x) => {
      if (x.startsWith(TURN_MARK.reflect))
        return [
          {
            text: JSON.stringify({
              gaps: [{ question: "확인 못 한 증가율을 1차 자료로 확인", scope: "web" }],
            }),
          },
        ];
      if (!x.startsWith(TURN_MARK.subagent)) return undefined;
      if (x.includes("확인 못 한 증가율") && !x.includes(RETRY_MARK)) {
        gapRuns.push(x);
        return [
          { call: "web_fetch", input: { url: A.url } },
          {
            textRefs: notes({
              claim: "메모리 가격 회복",
              ref: "{{$0.sourceId}}",
              quote: RESEARCH_FIXTURE.memory,
            }),
          },
        ];
      }
      if (x.includes(RETRY_MARK)) return [{ text: "DONE" }];
      return [
        { call: "web_fetch", input: { url: A.url } },
        {
          textRefs: notes({
            claim: "수출이 50% 늘었다",
            ref: "{{$0.sourceId}}",
            quote: RESEARCH_FIXTURE.wrong,
          }),
        },
      ];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect(gapRuns).toHaveLength(1);
    expect(stateOf(t, job.id).questions.some((q) => q.question.includes("확인 못 한 증가율"))).toBe(true);
  });

  it("one page reached by two URLs is one source: the question is still retried (review #237 7차)", async () => {
    const via: FixturePage & { finalUrl: string } = {
      url: "https://fixture.agentlee.test/r/chips-a",
      finalUrl: A.url,
      title: "10월 반도체 수출 32% 증가",
      site: "가나다 신문",
      text: (FIXTURE_PAGES[0] as { text: string }).text,
    };
    const retries: string[] = [];
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /배경/.test(x))) return undefined;
      if (x.includes(RETRY_MARK)) {
        retries.push(x);
        return [{ text: "DONE" }];
      }
      return [
        { call: "web_fetch", input: { url: A.url } },
        { call: "web_fetch", input: { url: via.url } },
        {
          textRefs: notes(
            { claim: "메모리 가격 회복", ref: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory },
            { claim: "32% 증가", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.growth },
          ),
        },
      ];
    });
    const t = await start({ script, pages: [via] });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const q2 = stateOf(t, job.id).questions[1]!;
    // Two source rows (two URLs), one page.
    expect(new Set(q2.found.map((n) => n.sourceId)).size).toBe(2);
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(end.questions[1]!.sources).toBe(1);
    expect(retries).toHaveLength(1);
  });

  it("rows of one body (a redirect target that changed, a direct fetch) are one source (review #237 16·17차)", async () => {
    const oldUrl = "https://fixture.agentlee.test/docs/old.pdf";
    const newUrl = "https://agency.gov/docs/new.pdf";
    let oldFetches = 0;
    const text = (FIXTURE_PAGES[0] as { text: string }).text;
    const moving = {
      url: oldUrl,
      title: "보고서",
      site: "기관",
      text,
      // The first fetch ends at the old address; later ones redirect to the agency's new one.
      get finalUrl() {
        return oldFetches++ === 0 ? oldUrl : newUrl;
      },
    };
    const direct = { url: newUrl, finalUrl: newUrl, title: "보고서", site: "기관", text };
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /배경/.test(x))) return undefined;
      if (!x.includes(RETRY_MARK))
        return [
          { call: "web_fetch", input: { url: oldUrl } },
          { textRefs: notes({ claim: "메모리", ref: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory }) },
        ];
      return [
        { call: "web_fetch", input: { url: oldUrl } },
        { call: "web_fetch", input: { url: newUrl } },
        { textRefs: notes({ claim: "32%", ref: "{{$1.sourceId}}", quote: RESEARCH_FIXTURE.growth }) },
      ];
    });
    const t = await start({ script, pages: [moving, direct] });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    const q2 = stateOf(t, job.id).questions[1]!;
    expect(q2.found).toHaveLength(2);
    expect(new Set(q2.found.map((n) => n.sourceId)).size).toBe(2);
    // Each row's own address (rows never change): the first at the old one, the direct fetch at the agency's.
    expect(q2.found.map((n) => n.sourceType)).toEqual(["other", "government"]);
    const end = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(end.questions[1]!.sources).toBe(1);
  });

  it("the runtime's own refusal (runtime_policy) is kept and never retried", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) ? [{ fail: "policy", code: "runtime_policy" as const }] : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const failed = await statusIs(t.app, job.id, "failed");
    expect(t.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(0);
    expect(failed.errorCode).toBe("runtime_policy");
  });

  it("a passing runtime error is retried once; an account's state (login) never — even with a note kept", async () => {
    for (const [first, retried, status] of [
      [[{ fail: "boom" }], true, "done"],
      [[{ fail: "login", code: "runtime_auth" as const }], false, "failed"],
      // It kept a note from one page, then the login failed: one source, yet no retry (review #237 2차).
      [
        [
          { call: "web_fetch", input: { url: A.url } },
          {
            textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\n`,
          },
          { fail: "login", code: "runtime_auth" as const },
        ],
        false,
        "done",
      ],
    ] as const) {
      const script = scripted((x) =>
        x.startsWith(TURN_MARK.subagent) && /배경/.test(x) && !x.includes(RETRY_MARK)
          ? (first as unknown as FakeStep[])
          : undefined,
      );
      const t = await start({ script });
      const { job } = await begin(t);
      await statusIs(t.app, job.id, "awaiting_approval");
      await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      await statusIs(t.app, job.id, "done");
      const retries = t.counting.turns.filter(
        (x) => x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) && /배경/.test(x),
      );
      expect(retries.length, JSON.stringify(first)).toBe(retried ? 1 : 0);
      expect(stateOf(t, job.id).questions[1]!.status as unknown, JSON.stringify(first)).toBe(status);
    }
    // Several whole jobs in a row: more time than the default under a full-suite load.
  }, 30_000);

  it("nothing verified: the job fails with how the last runs ended (a retry's login failure, not the first error)", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? x.includes(RETRY_MARK)
          ? [{ fail: "login", code: "runtime_auth" }]
          : [{ fail: "boom" }]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const failed = await statusIs(t.app, job.id, "failed");
    expect(failed.errorCode).toBe("runtime_auth");
  });

  it("nothing verified and every retry ended cleanly: the job ends as no_findings, not the first runtime error", async () => {
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? x.includes(RETRY_MARK)
          ? [{ text: "DONE" }]
          : [{ fail: "boom" }]
        : undefined,
    );
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const failed = await statusIs(t.app, job.id, "failed");
    expect(failed.errorCode).toBe("no_findings");
    expectNoReport(t, conversationId, job.messageId);
  });

  it("a runtime error whose retry was skipped for time is still the job's error", async () => {
    const clock = new ManualClock();
    let approvedAt = 0;
    const script = scripted((x) => {
      if (!x.startsWith(TURN_MARK.subagent)) return undefined;
      if (!x.includes(RETRY_MARK)) return [{ fail: "boom" }];
      // The first retry ends cleanly and leaves 2.5 minutes: the second is skipped when its slot comes.
      clock.advance(approvedAt + 20 * MIN - 2.5 * MIN - clock.now());
      return [{ text: "DONE" }];
    });
    const t = await start({ script, clock, limits: { concurrency: 1 } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    approvedAt = t.app.research!.get(job.id)!.approvedAt!;
    const failed = await statusIs(t.app, job.id, "failed");
    expect(t.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(1);
    expect(failed.errorCode).toBe("runtime_error");
  });

  it("resumed after a restart, research that then ran and found nothing is no_findings, not server_restart", async () => {
    const db = createTestDb();
    const hold = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "nothing-hold" }] : undefined));
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.active === 2, "running sub-researchers");
    await t1.app.close();
    const nothing = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ text: "DONE" }] : undefined));
    const t2 = await start({ db, family: false, script: nothing });
    const failed = await statusIs(t2.app, job.id, "failed");
    expect(t2.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(2);
    expect(failed.errorCode).toBe("no_findings");
  });

  /** A job held in research, closed, its checkpoint rewritten by `edit` — then resumed. */
  async function resumedWith(
    edit: (
      state: { questions: Record<string, unknown>[] } & Record<string, unknown>,
      ctx: { db: Db; conversationId: string; ownerId: string },
    ) => void,
    approvedAgo?: number,
  ) {
    const db = createTestDb();
    const hold = scripted((x) => (x.startsWith(TURN_MARK.subagent) ? [{ gate: "edit-hold" }] : undefined));
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t1.counting.active === 2, "running sub-researchers");
    await t1.app.close();
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as { questions: Record<string, unknown>[] } & Record<string, unknown>;
    edit(state, { db, conversationId: job.conversationId, ownerId: t1.f.users.owner.id });
    db.$client.prepare("update research_jobs set state = ? where id = ?").run(JSON.stringify(state), job.id);
    if (approvedAgo !== undefined)
      db.$client
        .prepare("update research_jobs set approved_at = ? where id = ?")
        .run(Date.now() - approvedAgo, job.id);
    const t2 = await start({ db, family: false });
    return { t2, job, db };
  }

  it("a checkpoint whose notes have no page key: the page is read from the source rows before the retry decision", async () => {
    const { t2, job } = await resumedWith((state, { db, conversationId, ownerId }) => {
      // One page, two source rows (a redirect's URL and the final URL), as the code before #234 stored them.
      const store = new SourceStore(db);
      const scope = { userId: ownerId, conversationId, runId: "research:old" };
      const page = (url: string) =>
        store.addPage(scope, {
          url,
          finalUrl: A.url,
          title: "10월 반도체 수출",
          site: "가나다 신문",
          contentType: "text/html",
          body: (FIXTURE_PAGES[0] as { text: string }).text,
          truncated: false,
        })!.id;
      const a = page(A.url);
      const b = page("https://fixture.agentlee.test/r/chips-a");
      expect(a).not.toBe(b);
      Object.assign(state.questions[0]!, { status: "done", retried: true });
      Object.assign(state.questions[1]!, {
        status: "done",
        sources: 2,
        found: [
          { id: "n1", claim: "메모리", quote: RESEARCH_FIXTURE.memory, sourceId: a, title: "t" },
          { id: "n2", claim: "32%", quote: RESEARCH_FIXTURE.growth, sourceId: b, title: "t" },
        ],
      });
    });
    await statusIs(t2.app, job.id, "done");
    const retries = t2.counting.turns.filter((x) => x.includes(RETRY_MARK));
    expect(retries).toHaveLength(1);
    expect(retries[0]).toContain("수출 증가의 배경");
    const after = JSON.parse(t2.app.research!.get(job.id)!.state) as { questions: { sources: number }[] };
    expect(after.questions[1]!.sources).toBe(1);
  });

  it("restored notes of one passage of one page reached by two URLs become one note (no retry needed)", async () => {
    const [, B] = FIXTURE_PAGES as [unknown, { url: string; text: string }];
    const { t2, job } = await resumedWith((state, { db, conversationId, ownerId }) => {
      const store = new SourceStore(db);
      const scope = { userId: ownerId, conversationId, runId: "research:old" };
      const page = (url: string, finalUrl: string, body: string) =>
        store.addPage(scope, {
          url,
          finalUrl,
          title: "t",
          site: "s",
          contentType: "text/html",
          body,
          truncated: false,
        })!.id;
      const a = page(A.url, A.url, (FIXTURE_PAGES[0] as { text: string }).text);
      const a2 = page(
        "https://fixture.agentlee.test/r/chips-a",
        A.url,
        (FIXTURE_PAGES[0] as { text: string }).text,
      );
      const b = page(B.url, B.url, B.text);
      Object.assign(state.questions[0]!, { status: "done", retried: true });
      Object.assign(state.questions[1]!, {
        status: "done",
        sources: 3,
        found: [
          { id: "n1", claim: "메모리", quote: RESEARCH_FIXTURE.memory, sourceId: a, title: "t" },
          { id: "n2", claim: "메모리", quote: RESEARCH_FIXTURE.memory, sourceId: a2, title: "t" },
          { id: "n3", claim: "통계", quote: RESEARCH_FIXTURE.stats, sourceId: b, title: "t" },
        ],
      });
    });
    await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.includes(RETRY_MARK))).toHaveLength(0);
    const after = JSON.parse(t2.app.research!.get(job.id)!.state) as {
      questions: { sources: number; found: { id: string }[] }[];
    };
    expect(after.questions[1]!.found.map((n) => n.id)).toEqual(["n1", "n3"]);
    expect(after.questions[1]!.sources).toBe(2);
  });

  it("every restored checkpoint is normalised — notes that already carry their page key, in research or writing", async () => {
    for (const stage of ["research", "write"] as const) {
      const { t2, job } = await resumedWith((state, { db, conversationId, ownerId }) => {
        const store = new SourceStore(db);
        const scope = { userId: ownerId, conversationId, runId: "research:old" };
        const add = (url: string) =>
          store.addPage(scope, {
            url,
            finalUrl: A.url,
            title: "t",
            site: "s",
            contentType: "text/html",
            body: (FIXTURE_PAGES[0] as { text: string }).text,
            truncated: false,
          })!.id;
        const a = add(A.url);
        const a2 = add(`https://fixture.agentlee.test/r/${stage}`);
        const key = `u:${A.url}`;
        for (const q of state.questions) Object.assign(q, { status: "done", retried: true });
        Object.assign(state.questions[1]!, {
          sources: 2,
          found: [
            {
              id: "n1",
              claim: "메모리",
              quote: RESEARCH_FIXTURE.memory,
              sourceId: a,
              sourceKey: key,
              title: "t",
            },
            {
              id: "n2",
              claim: "메모리",
              quote: `${RESEARCH_FIXTURE.memory} `,
              sourceId: a2,
              sourceKey: key,
              title: "t",
            },
          ],
        });
        if (stage === "write") {
          state.stage = "write";
          db.$client
            .prepare("update research_jobs set status = 'writing' where conversation_id = ?")
            .run(conversationId);
        }
      });
      await statusIs(t2.app, job.id, "done");
      const writer = t2.counting.turns.find((x) => x.startsWith(TURN_MARK.writer))!;
      // The writer got the passage once.
      expect(writer.split(RESEARCH_FIXTURE.memory).length - 1, stage).toBe(1);
      const after = JSON.parse(t2.app.research!.get(job.id)!.state) as {
        questions: { sources: number; found: { id: string }[] }[];
      };
      expect(
        after.questions[1]!.found.map((n) => n.id),
        stage,
      ).toEqual(["n1"]);
      expect(after.questions[1]!.sources, stage).toBe(1);
    }
  }, 30_000);

  it("the API view of a job counts rows of one body once, even for notes stored before body keys (read only)", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    // As a job finished by older code: two rows of one body under two URL keys, the stored count 2.
    const store = new SourceStore(t.db);
    const scope = { userId: t.f.users.owner.id, conversationId: job.conversationId, runId: "research:old" };
    const body = (FIXTURE_PAGES[0] as { text: string }).text;
    const add = (url: string) =>
      store.addPage(scope, {
        url,
        finalUrl: url,
        title: "t",
        site: "s",
        contentType: "text/html",
        body,
        truncated: false,
      })!.id;
    const a = add("https://fixture.agentlee.test/x/one");
    const b = add("https://fixture.agentlee.test/x/two");
    const row = t.db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as { questions: Record<string, unknown>[] };
    Object.assign(state.questions[1]!, {
      sources: 2,
      found: [
        {
          id: "n1",
          claim: "c",
          quote: "q1",
          sourceId: a,
          sourceKey: "u:https://fixture.agentlee.test/x/one",
        },
        { id: "n2", claim: "c", quote: "q2", sourceId: b },
      ],
    });
    const saved = JSON.stringify(state);
    t.db.$client.prepare("update research_jobs set state = ? where id = ?").run(saved, job.id);
    const view = ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${job.id}`)).json());
    expect(view.questions[1]!.sources).toBe(1);
    // Nothing written back.
    expect(
      (t.db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as { state: string })
        .state,
    ).toBe(saved);
  });

  it("resumed where only the reflection then runs (nothing found): no_findings, not server_restart", async () => {
    const { t2, job } = await resumedWith((state) => {
      for (const q of state.questions)
        Object.assign(q, { status: "done", retried: true, found: [], sources: 0 });
    });
    const failed = await statusIs(t2.app, job.id, "failed");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.reflect))).toHaveLength(1);
    expect(failed.errorCode).toBe("no_findings");
  });

  it("failing with a question skipped for time keeps its state (skipped, the time limit) with the error", async () => {
    const { t2, job, db } = await resumedWith((state) => {
      Object.assign(state.questions[0]!, { status: "done", retried: true, found: [], sources: 0 });
      Object.assign(state.questions[1]!, {
        status: "waiting",
        retried: true,
        failure: "runtime_error",
        found: [],
        sources: 0,
      });
    }, 21 * MIN);
    const failed = await statusIs(t2.app, job.id, "failed");
    expect(failed.errorCode).toBe("runtime_error");
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const saved = JSON.parse(row.state) as {
      timedOut: boolean;
      questions: { status: string; skipped?: string }[];
    };
    expect(saved.timedOut).toBe(true);
    expect(saved.questions[1]).toMatchObject({ status: "capped", skipped: "time" });
  });

  it('resumed with no research time left: what was waiting is under the time limit, not "no evidence"', async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "late-budget-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.counting.active === 1 && t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "q1 done",
    );
    await t1.app.close();
    // The research budget (20 minutes) already spent; the deadline still ahead for the writer.
    db.$client
      .prepare("update research_jobs set approved_at = ? where id = ?")
      .run(Date.now() - 21 * MIN, job.id);
    const t2 = await start({ db, family: false });
    const end = await statusIs(t2.app, job.id, "done");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
    const after = JSON.parse(end.state) as { timedOut: boolean; questions: { skipped?: string }[] };
    expect(after.timedOut).toBe(true);
    expect(after.questions[1]!.skipped).toBe("time");
    const report = t2.app.artifacts!.version(JSON.parse(end.result!).artifactId, 1)!.content;
    expect(report).not.toContain("수출 증가의 배경은 무엇인가");
  });

  it("time is checked again after the reflection: no new round, or no extra round, that no longer fits", async () => {
    // The clock is put just above a threshold before the reflection (in the background question's retry, the last
    // step before it); the reflection then takes one minute (inside its 90 s) and names a gap.
    for (const [limits, before, rounds] of [
      // 3.5 minutes left before (a round fits), 2.5 after: no new round — the gap is not even added.
      [{}, 3.5 * MIN, 0],
      [{}, 4.5 * MIN, 1],
      // No regular gap round (maxDepth 0): the extra one needs 8 minutes — 8.5 before, 7.5 after.
      [{ maxDepth: 0 }, 8.5 * MIN, 0],
      [{ maxDepth: 0 }, 9.5 * MIN, 1],
    ] as const) {
      const clock = new ManualClock();
      const t0 = clock.now();
      let approvedAt = 0;
      const script = scripted((x) => {
        if (x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) && /배경/.test(x)) {
          clock.advance(approvedAt + 20 * MIN - before - clock.now());
          return [{ text: "DONE" }];
        }
        if (!x.startsWith(TURN_MARK.reflect)) return undefined;
        clock.advance(MIN);
        return [{ text: JSON.stringify({ gaps: [{ question: "새 각도의 보강 질문", scope: "web" }] }) }];
      });
      const t = await start({ script, clock, limits });
      const { job } = await begin(t);
      await statusIs(t.app, job.id, "awaiting_approval");
      await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      approvedAt = t.app.research!.get(job.id)!.approvedAt ?? t0;
      await until(() => {
        const s = t.app.research!.get(job.id)!.status;
        if (s === "writing") clock.advance(MIN);
        return s === "done" || s === "failed";
      }, "the end");
      const label = `${JSON.stringify(limits)} ${before / MIN}`;
      const gap = t.counting.turns.filter(
        (x) => x.startsWith(TURN_MARK.subagent) && x.includes("새 각도") && !x.includes(RETRY_MARK),
      );
      expect(gap, label).toHaveLength(rounds);
      // Not merely left unasked: when it does not fit, the gap question is never added.
      expect(
        stateOf(t, job.id).questions.some((q) => q.question.includes("새 각도")),
        label,
      ).toBe(rounds > 0);
    }
    // Several whole jobs in a row: more time than the default under a full-suite load.
  }, 30_000);

  it("each queued retry checks the time when it gets its slot: a fourth one behind three does not start late", async () => {
    let moved = false;
    let started = 0;
    const clock = new ManualClock();
    let approvedAt = 0;
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK))) return undefined;
      // The third retry to start (the pool is full) moves the clock to 2.5 minutes before the end of research.
      if (++started === 3 && !moved) {
        moved = true;
        clock.advance(approvedAt + 20 * MIN - 2.5 * MIN - clock.now());
      }
      return [{ text: "DONE" }];
    });
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const subQuestions = Array.from({ length: 4 }, (_, i) => ({ question: `측면 ${i + 1}`, scope: "web" }));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, { subQuestions });
    approvedAt = t.app.research!.get(job.id)!.approvedAt!;
    await until(() => {
      const s = t.app.research!.get(job.id)!.status;
      if (s === "writing") clock.advance(MIN);
      return s === "done" || s === "failed";
    }, "the end");
    const retries = t.counting.turns.filter(
      (x) => x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK),
    );
    expect(retries).toHaveLength(3);
  });

  it("a retry still waiting after a restart starts only with a round's time left", async () => {
    const db = createTestDb();
    const hold = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes("배경") ? [{ gate: "retry-restart-hold" }] : undefined,
    );
    const t1 = await start({ db, script: hold });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t1.counting.active === 1 && t1.app.research!.get(job.id)!.state.includes('"status":"done"'),
      "q1 done",
    );
    await t1.app.close();
    const row = db.$client.prepare("select state from research_jobs where id = ?").get(job.id) as {
      state: string;
    };
    const state = JSON.parse(row.state) as { questions: Record<string, unknown>[] };
    // As if the server stopped right after it queued the background question's retry.
    Object.assign(state.questions[1]!, { status: "waiting", retried: true, found: [], sources: 0 });
    // …and a third-round gap question queued (review #237 2차).
    state.questions.push({
      id: "r3q1",
      question: "늦은 보강 질문",
      scope: "web",
      round: 3,
      status: "waiting",
      sources: 0,
      found: [],
      dropped: 0,
    });
    // 45 seconds of research left.
    const approvedAt = Date.now() - (20 * MIN - 45_000);
    db.$client
      .prepare("update research_jobs set state = ?, approved_at = ? where id = ?")
      .run(JSON.stringify(state), approvedAt, job.id);
    const t2 = await start({ db, family: false });
    const end = await statusIs(t2.app, job.id, "done", "failed");
    expect(t2.counting.turns.filter((x) => x.startsWith(TURN_MARK.subagent))).toHaveLength(0);
    // Skipped for lack of time (review #237 3차): under the time limit, not "근거를 찾지 못한 하위 질문".
    const after = JSON.parse(end.state) as {
      timedOut: boolean;
      questions: { id: string; skipped?: string }[];
    };
    expect(after.timedOut).toBe(true);
    expect(after.questions.find((q) => q.id === "r3q1")!.skipped).toBe("time");
    expect(end.status).toBe("done");
    const report = t2.app.artifacts!.version(JSON.parse(end.result!).artifactId, 1)!.content;
    expect(report).not.toContain("늦은 보강 질문");
    expect(JSON.parse(end.result!)).toMatchObject({ timedOut: true });
  });
});

describe("깊이 조사: live progress — activity, phase, last activity (#232)", () => {
  const P = "mcp__agentlee__";
  /** The scripts below hold their sub-researchers; #234's automatic retry of a weak one ends at once. */
  const held = (over: (text: string) => FakeStep[] | undefined) =>
    scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) ? [{ text: "DONE" }] : over(x),
    );
  const view = async (t: Awaited<ReturnType<typeof start>>, id: string) =>
    ResearchJob.parse((await t.api(t.f.cookies.owner, "GET", `/api/research/${id}`)).json());
  const untilView = async (
    t: Awaited<ReturnType<typeof start>>,
    id: string,
    ok: (v: ResearchJob) => boolean,
    what: string,
  ) => {
    const end = Date.now() + 4_000;
    for (;;) {
      const v = await view(t, id);
      if (ok(v)) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("shows each running sub-question's latest call (sanitised), the reflection and writing phases", async () => {
    const script = held((x) => {
      if (x.startsWith(TURN_MARK.subagent) && /증가율/.test(x))
        return [
          {
            tool: `${P}web_search`,
            ms: 0,
            input: {
              query: "10월 반도체 https://user:pw@www.example.com/a?token=abc123 수출 증가율 plainword42x",
            },
          },
          { gate: "progress-search" },
          { call: "web_fetch", input: { url: A.url } },
          { gate: "progress-q1" },
          {
            textRefs: `NOTE ${JSON.stringify({ claim: "메모리", sourceId: "{{$0.sourceId}}", quote: RESEARCH_FIXTURE.memory })}\nDONE`,
          },
        ];
      if (x.startsWith(TURN_MARK.subagent)) return [{ gate: "progress-q2" }, { text: "DONE" }];
      if (x.startsWith(TURN_MARK.reflect)) return [{ gate: "progress-reflect" }, { text: '{"gaps": []}' }];
      if (x.startsWith(TURN_MARK.writer)) return [{ gate: "progress-write" }, ...(researchSteps(x) ?? [])];
      return undefined;
    });
    const t = await start({ script });
    const { conversationId, job } = await begin(t);
    shareWithShared(t.f, conversationId);
    await statusIs(t.app, job.id, "awaiting_approval");
    const waiting = await view(t, job.id);
    // Waiting for the owner: no phase, no clock.
    expect(waiting.phase).toBeNull();
    expect(waiting.lastActivityAt).toBeNull();
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    // The search: which search it is — never its words (no free text in a label).
    const searching = await untilView(
      t,
      job.id,
      (v) => v.questions[0]?.activity?.kind === "search",
      "search",
    );
    expect(searching.phase).toBe("researching");
    expect(searching.questions[0]!.activity!.label).toBe("검색 중 · 1번째 검색");
    expect(searching.questions[1]!.status).toBe("running");
    expect(searching.questions[1]!.activity).toBeNull();
    expect(searching.lastActivityAt).toBeGreaterThan(0);
    // A share recipient (#29): the phase, the time and the counts — not what was searched or read.
    const theirs = ResearchJob.parse(
      (await t.api(t.f.cookies.shared, "GET", `/api/research/${job.id}`)).json(),
    );
    expect(theirs.phase).toBe("researching");
    expect(theirs.lastActivityAt).toBeGreaterThan(0);
    expect(theirs.questions.map((q) => q.activity)).toEqual([null, null]);
    releaseGate("progress-search");
    // The fetch: which page of the step it is — never its address.
    const fetched = await untilView(
      t,
      job.id,
      (v) => v.questions[0]?.activity?.kind === "fetch",
      "the fetch",
    );
    expect(fetched.questions[0]!.activity!.label).toBe("페이지 읽는 중 · 1번째 페이지");
    // A line that is somehow not valid (here: put in by hand) is left out — never the job, in GET and the stream.
    const kept = t.app.research!.progressOf(job.id)!.activity as Map<string, unknown>;
    kept.set("q2", { kind: "fetch", label: "x".repeat(300), at: 1 });
    const address = await t.app.listen({ port: 0, host: "127.0.0.1" });
    const first = async (cookie: string) => {
      const res = await fetch(`${address}/api/research/${job.id}/events`, {
        headers: { cookie, host: "localhost:3000" },
      });
      const reader = res.body!.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) throw new Error("no event");
        buf += dec.decode(value, { stream: true });
        const data = /^data: (.*)$/m.exec(buf)?.[1];
        if (data && buf.includes("\n\n")) {
          await reader.cancel();
          return ResearchJob.parse(JSON.parse(data));
        }
      }
    };
    const mine = await first(t.f.cookies.owner);
    expect(mine.questions.map((q) => q.activity?.label ?? null)).toEqual([
      "페이지 읽는 중 · 1번째 페이지",
      null,
    ]);
    expect((await view(t, job.id)).questions[1]!.activity).toBeNull();
    // The share recipient's stream: no lines at all.
    expect((await first(t.f.cookies.shared)).questions.map((q) => q.activity)).toEqual([null, null]);
    kept.delete("q2");
    releaseGate("progress-q1");
    releaseGate("progress-q2");
    // The lead's reflection has a phase of its own ("보강할 곳 찾는 중").
    const reflecting = await untilView(t, job.id, (v) => v.phase === "reflecting", "reflecting");
    expect(reflecting.status).toBe("researching");
    expect(reflecting.questions.every((q) => q.activity === null)).toBe(true);
    releaseGate("progress-reflect");
    await untilView(t, job.id, (v) => v.phase === "writing", "writing");
    releaseGate("progress-write");
    await statusIs(t.app, job.id, "done");
    const end = await view(t, job.id);
    expect(end.phase).toBeNull();
    expect(end.lastActivityAt).toBeNull();
    expect(end.questions.every((q) => q.activity === null)).toBe(true);
    // Gone with the execution: nothing of it is kept (a restart begins from the saved status).
    expect(t.app.research!.progressOf(job.id)).toBeUndefined();
  });

  it("coalesces activity broadcasts (≤ 1 per window, no database write) and never holds back a status change", async () => {
    const clock = new ManualClock();
    const searches = Array.from({ length: 6 }, (_, i): FakeStep => ({
      tool: `${P}web_search`,
      ms: 0,
      input: { query: `검색어 ${i + 1}` },
    }));
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [...searches, { gate: "throttle-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "throttle-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const versions: number[] = [];
    const off = t.app.research!.subscribe(job.id, () => versions.push(t.app.research!.get(job.id)!.version));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(
      () => t.app.research!.progressOf(job.id)?.activity.get("q1")?.label === "검색 중 · 6번째 검색",
      "six searches",
    );
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    const version = t.app.research!.get(job.id)!.version;
    // Activity is not saved: the row's version counts only its saved steps.
    const activityOnly = (list: number[]) => list.length - new Set(list).size;
    const before = activityOnly(versions);
    // The clock has not moved since the last saved step went out: the six calls (and their ends) wait in one window.
    expect(before).toBe(0);
    clock.advance(1500);
    // The window's end: one broadcast for all of them, with the latest line.
    expect(activityOnly(versions)).toBe(1);
    expect(versions.at(-1)).toBe(version);
    expect(t.app.research!.get(job.id)!.version).toBe(version);
    expect((await view(t, job.id)).questions[0]!.activity).toMatchObject({
      kind: "search",
      label: "검색 중 · 6번째 검색",
    });
    // A status change goes at once, whatever the throttle holds.
    const n = versions.length;
    releaseGate("throttle-q1");
    releaseGate("throttle-q2");
    await until(() => versions.length > n && versions.at(-1)! > version, "the next saved step");
    await statusIs(t.app, job.id, "done");
    expect(versions.at(-1)).toBe(t.app.research!.get(job.id)!.version);
    off();
  });

  it("a retry goes on counting its sub-question's searches, with no line until its first call", async () => {
    const search = (q: string): FakeStep => ({ tool: `${P}web_search`, ms: 0, input: { query: q } });
    const script = scripted((x) => {
      if (!(x.startsWith(TURN_MARK.subagent) && /증가율/.test(x))) return undefined;
      // The retry: held before and after its first search.
      if (x.includes(RETRY_MARK))
        return [{ gate: "retry-before-232" }, search("다시"), { gate: "retry-after-232" }, { text: "DONE" }];
      // The first run: two searches and nothing verified (so it is retried).
      return [search("하나"), search("둘"), { text: "DONE" }];
    });
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    const retryRunning = () =>
      t.counting.turns.some(
        (x) => x.startsWith(TURN_MARK.subagent) && x.includes(RETRY_MARK) && /증가율/.test(x),
      );
    await until(retryRunning, "the retry");
    const before = await view(t, job.id);
    expect(before.questions[0]!.status).toBe("running");
    expect(before.questions[0]!.activity).toBeNull();
    releaseGate("retry-before-232");
    const after = await untilView(t, job.id, (v) => !!v.questions[0]?.activity, "the retry's search");
    expect(after.questions[0]!.activity!.label).toBe("검색 중 · 3번째 검색");
    releaseGate("retry-after-232");
    await statusIs(t.app, job.id, "done", "failed");
  });

  it("counts what a retry's merge leaves out as 제외 too: a duplicate of the first run's note, or one over the cap", async () => {
    const note = (claim: string, ref: string, quote: string) =>
      `NOTE ${JSON.stringify({ claim, sourceId: ref, quote })}\n`;
    const run = async (o: {
      limits?: { notesPerQuestion: number };
      first: FakeStep[];
      retry: FakeStep[];
    }) => {
      const script = scripted((x) =>
        x.startsWith(TURN_MARK.subagent) && /증가율/.test(x)
          ? x.includes(RETRY_MARK)
            ? o.retry
            : o.first
          : undefined,
      );
      const t = await start({ script, ...(o.limits ? { limits: o.limits } : {}) });
      const { job } = await begin(t);
      await statusIs(t.app, job.id, "awaiting_approval");
      await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
      await statusIs(t.app, job.id, "done");
      return (await view(t, job.id)).questions[0]!;
    };
    const [Pa, Pb] = FIXTURE_PAGES as [{ url: string }, { url: string }];
    // One verified note from one page (so retried); the retry finds the same passage again: kept once, 제외 1.
    const dup = await run({
      first: [
        { call: "web_fetch", input: { url: Pa.url } },
        { textRefs: note("메모리", "{{$0.sourceId}}", RESEARCH_FIXTURE.memory) + "DONE" },
      ],
      retry: [
        { call: "web_fetch", input: { url: Pa.url } },
        { textRefs: note("메모리 다시", "{{$0.sourceId}}", RESEARCH_FIXTURE.memory) + "DONE" },
      ],
    });
    expect(dup).toMatchObject({ notes: 1, dropped: 1 });
    // At the cap (2 here) from one page, the retry adds one from another page: still 2 kept, 제외 1.
    const cap = await run({
      limits: { notesPerQuestion: 2 },
      first: [
        { call: "web_fetch", input: { url: Pa.url } },
        {
          textRefs:
            note("증가", "{{$0.sourceId}}", RESEARCH_FIXTURE.growth) +
            note("메모리", "{{$0.sourceId}}", RESEARCH_FIXTURE.memory) +
            "DONE",
        },
      ],
      retry: [
        { call: "web_fetch", input: { url: Pb.url } },
        { textRefs: note("통계", "{{$0.sourceId}}", RESEARCH_FIXTURE.stats) + "DONE" },
      ],
    });
    expect(cap).toMatchObject({ notes: 2, dropped: 1 });
  }, 15_000); // Two research runs end to end: 5.2 s on a busy CI shard (PR #302) — not a slow path of its own.

  it("제외 is always what was submitted but not kept: past the cap in one run, and a duplicate removed on restore", async () => {
    // One more good note than the cap in one run (the cap is 2 here — 12 in use): the cap kept, one left out.
    const note = (quote: string) =>
      `NOTE ${JSON.stringify({ claim: "증가", sourceId: "{{$0.sourceId}}", quote })}\n`;
    const quotes = [
      RESEARCH_FIXTURE.growth,
      RESEARCH_FIXTURE.memory,
      "업계는 연말까지 증가세가 이어질 것으로 본다.",
    ];
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && /증가율/.test(x) && !x.includes(RETRY_MARK)
        ? [{ call: "web_fetch", input: { url: A.url } }, { textRefs: quotes.map(note).join("") + "DONE" }]
        : undefined,
    );
    const t = await start({ script, limits: { notesPerQuestion: 2 } });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect((await view(t, job.id)).questions[0]).toMatchObject({ notes: 2, dropped: 1 });
    // Parsed past the cap, counted all the same.
    expect(
      parseNotesCounted(quotes.map((q) => note(q).replace("{{$0.sourceId}}", "s")).join(""), 2),
    ).toMatchObject({
      submitted: 3,
    });

    // Restoring a checkpoint with the same passage twice (from before #232: no `submitted`): one kept, 제외 1 — and
    // normalising the same state again counts nothing twice.
    const e = t.app.research! as unknown as {
      normalizeNotes(row: unknown, state: { questions: QuestionRecord[] }): void;
    };
    const n = { id: "n1", claim: "c", quote: "같은 구절", sourceId: "s-gone" };
    const q: QuestionRecord = {
      id: "q1",
      question: "질문",
      scope: "web",
      round: 0,
      status: "done",
      sources: 1,
      found: [n, { ...n, id: "n2", quote: "같은  구절" }],
      dropped: 0,
    };
    const state = { questions: [q] };
    const row = t.app.research!.get(job.id)!;
    e.normalizeNotes(row, state);
    expect([q.found.length, q.dropped, q.submitted]).toEqual([1, 1, 2]);
    e.normalizeNotes(row, state);
    expect([q.found.length, q.dropped, q.submitted]).toEqual([1, 1, 2]);
  });

  it("a wall clock set back never holds an activity broadcast back longer than one window", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ gate: "clock-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "clock-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    let n = 0;
    const off = t.app.research!.subscribe(job.id, () => n++);
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): { onTool(c: { name: string }): void };
    };
    const q1 = e.hooks(t.app.research!.get(job.id)!, e.live.get(job.id), "q1");
    // The clock goes back a minute (an NTP step), then a search.
    clock.shiftWall(-60_000);
    q1.onTool({ name: `${P}web_search` });
    expect(n).toBe(0);
    clock.advance(ACTIVITY_EMIT_MS);
    expect(n).toBe(1);
    off();
    releaseGate("clock-q1");
    releaseGate("clock-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("broadcast timing follows the monotonic clock: wall jumps back or forward change nothing; text never puts a tool update off", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ gate: "mono-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "mono-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    type Hooks = { onTool(c: { name: string }): void; onText(): void };
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): Hooks;
    };
    const q1 = e.hooks(t.app.research!.get(job.id)!, e.live.get(job.id), "q1");
    const labels: (string | undefined)[] = [];
    const off = t.app.research!.subscribe(job.id, () =>
      labels.push(t.app.research!.progressOf(job.id)?.activity.get("q1")?.label),
    );
    clock.advance(ACTIVITY_EMIT_MS);
    // Codex's sequence: a search goes out at once; a fetch 100 ms later waits for the window; the wall clock goes
    // back a minute at 200 ms; then model text — the fetch still goes out at 1.5 s.
    q1.onTool({ name: `${P}web_search` });
    expect(labels).toEqual(["검색 중 · 1번째 검색"]);
    clock.advance(100);
    q1.onTool({ name: `${P}web_fetch` });
    clock.advance(100);
    clock.shiftWall(-60_000);
    q1.onText();
    expect(labels).toHaveLength(1);
    clock.advance(ACTIVITY_EMIT_MS - 200);
    expect(labels).toEqual(["검색 중 · 1번째 검색", "페이지 읽는 중 · 1번째 페이지"]);
    // A wall clock jump forward: the window still counts from the last broadcast.
    clock.shiftWall(3_600_000);
    q1.onTool({ name: `${P}web_search` });
    expect(labels).toHaveLength(2);
    clock.advance(ACTIVITY_EMIT_MS - 1);
    expect(labels).toHaveLength(2);
    clock.advance(1);
    expect(labels.at(-1)).toBe("검색 중 · 2번째 검색");
    off();
    releaseGate("mono-q1");
    releaseGate("mono-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("last activity is the latest event's time — a wall clock set back never makes it a time ahead", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ gate: "last-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "last-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): { onTool(c: { name: string }): void };
    };
    const q1 = e.hooks(t.app.research!.get(job.id)!, e.live.get(job.id), "q1");
    const lastOf = () =>
      toResearchJob(t.app.research!.get(job.id)!, {
        owned: true,
        now: clock.now(),
        live: t.app.research!.progressOf(job.id),
      }).lastActivityAt!;
    // The wall clock goes back an hour; then a search: that is the last activity, at the (new) wall time.
    clock.shiftWall(-3_600_000);
    q1.onTool({ name: `${P}web_search` });
    expect(lastOf()).toBe(clock.now());
    // The row's own time (written by the store's clock) does not win over it.
    expect(lastOf()).toBeLessThan(t.app.research!.get(job.id)!.updatedAt);
    releaseGate("last-q1");
    releaseGate("last-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("model text alone waits longer, but a tool call after it is not held back by that", async () => {
    const clock = new ManualClock();
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [
              { text: "생각하는 중 " },
              { tool: `${P}web_search`, ms: 0, input: { query: "텍스트 다음 검색" } },
              { gate: "text-q1" },
              ...slowNotes().slice(1),
            ]
          : [{ gate: "text-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script, clock });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const versions: number[] = [];
    const off = t.app.research!.subscribe(job.id, () => versions.push(t.app.research!.get(job.id)!.version));
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.app.research!.progressOf(job.id)?.activity.get("q1"), "the search");
    await until(() => t.counting.active === 2, "both running");
    await new Promise((r) => setTimeout(r, 100));
    const n = versions.length;
    clock.advance(1500);
    expect(versions.length).toBe(n + 1);
    releaseGate("text-q1");
    releaseGate("text-q2");
    await statusIs(t.app, job.id, "done");
    off();
  });

  it("counts each sub-question's searches and pages; an earlier call ending keeps the line; phase k/n follows its total", async () => {
    const script = held((x) =>
      x.startsWith(TURN_MARK.subagent)
        ? /증가율/.test(x)
          ? [{ call: "web_fetch", input: { url: A.url } }, { gate: "calls-q1" }, ...slowNotes().slice(1)]
          : [{ gate: "calls-q2" }, ...slowNotes().slice(1)]
        : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.app.research!.progressOf(job.id)?.activity.get("q1")?.kind === "fetch", "q1's fetch");
    await until(() => t.counting.active === 2, "both running");
    type Hooks = {
      onTool(c: { callId: string; name: string; input: unknown }): void;
      onToolEnd(c: { callId: string }): void;
    };
    // The engine's own hooks, driven the way overlapping calls of a real runtime would.
    const e = t.app.research! as unknown as {
      live: Map<string, unknown>;
      hooks(row: unknown, live: unknown, question: string): Hooks;
      setPhase(id: string, live: unknown, phase: string, k: { done: number; total: number } | null): void;
    };
    const live = e.live.get(job.id);
    const row = t.app.research!.get(job.id)!;
    const q1 = e.hooks(row, live, "q1");
    const q2 = e.hooks(row, live, "q2");
    const line = (q: string) => t.app.research!.progressOf(job.id)!.activity.get(q);
    // Each sub-question counts its searches and pages over its runs (its real fetch before: page 1); any fetch counts
    // (a blank or broken URL too) and is the line now.
    q1.onTool({ callId: "c1", name: `${P}web_search`, input: { query: "검색 A" } });
    expect(line("q1")).toMatchObject({ kind: "search", label: "검색 중 · 1번째 검색" });
    q1.onTool({ callId: "c2", name: `${P}web_fetch`, input: { url: "" } });
    expect(line("q1")).toMatchObject({ kind: "fetch", label: "페이지 읽는 중 · 2번째 페이지" });
    // The search started before it ends: the line stays the fetch's.
    q1.onToolEnd({ callId: "c1" });
    expect(line("q1")).toMatchObject({ kind: "fetch", label: "페이지 읽는 중 · 2번째 페이지" });
    q1.onTool({ callId: "c3", name: `${P}web_fetch`, input: { url: "not a url" } });
    expect(line("q1")).toMatchObject({ label: "페이지 읽는 중 · 3번째 페이지" });
    q1.onTool({ callId: "c4", name: `${P}web_search`, input: {} });
    expect(line("q1")).toMatchObject({ label: "검색 중 · 2번째 검색" });
    // Another sub-question's step with the same call id (ids are per turn) is its own, with its own counts.
    q2.onTool({ callId: "c2", name: `${P}web_search`, input: { query: "다른 단계" } });
    q2.onToolEnd({ callId: "c2" });
    expect(line("q2")).toMatchObject({ kind: "search", label: "검색 중 · 1번째 검색" });
    expect(line("q1")).toMatchObject({ label: "검색 중 · 2번째 검색" });
    // k of n: a new total counts even when k is the same.
    e.setPhase(job.id, live, "writing", { done: 1, total: 3 });
    e.setPhase(job.id, live, "writing", { done: 1, total: 5 });
    expect(t.app.research!.progressOf(job.id)!.phaseProgress).toEqual({ done: 1, total: 5 });
    releaseGate("calls-q1");
    releaseGate("calls-q2");
    await statusIs(t.app, job.id, "done");
  });

  it("enters writing with its phase in the same broadcast; a resumed job is told apart by its process (boot), with nothing written", async () => {
    const db = createTestDb();
    const holdWriter = held((x) =>
      x.startsWith(TURN_MARK.writer) ? [{ gate: "write-hold-232" }] : undefined,
    );
    const t1 = await start({ db, script: holdWriter });
    const { job } = await begin(t1);
    await statusIs(t1.app, job.id, "awaiting_approval");
    const seen: [string, string | null | undefined][] = [];
    t1.app.research!.subscribe(job.id, () => {
      const row = t1.app.research!.get(job.id)!;
      const v = toResearchJob(row, {
        owned: true,
        now: Date.now(),
        live: t1.app.research!.progressOf(job.id),
      });
      seen.push([v.status, v.phase]);
    });
    await t1.api(t1.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t1.app, job.id, "writing");
    await until(() => t1.counting.turns.some((x) => x.startsWith(TURN_MARK.writer)), "the writer");
    // Never "writing" with the research phase still on it.
    expect(seen.filter(([status]) => status === "writing").map(([, phase]) => phase)).not.toContain(
      "researching",
    );
    expect(seen.find(([status]) => status === "writing")?.[1]).toBe("writing");
    const before = t1.app.research!.get(job.id)!.version;
    const old = ResearchJob.parse(
      (await t1.api(t1.f.cookies.owner, "GET", `/api/research/${job.id}`)).json(),
    );
    await t1.app.close();
    // Resumed (writing again) without a write of its own: the same version, a new process — a page takes it as newer
    // (newest(): another boot wins), whatever the clocks or counts.
    const t2 = await start({ db, family: false, script: holdWriter });
    await until(() => t2.app.research!.progressOf(job.id), "the resumed job's progress");
    expect(t2.app.research!.get(job.id)!).toMatchObject({ status: "writing", version: before });
    const api2 = (url: string) =>
      t2.app.inject({ method: "GET", url, headers: { host: "localhost:3000", cookie: t1.f.cookies.owner } });
    const now = ResearchJob.parse((await api2(`/api/research/${job.id}`)).json());
    expect(old.boot).toMatch(/^[0-9a-f]{8}$/);
    expect(now.boot).toMatch(/^[0-9a-f]{8}$/);
    expect(now.boot).not.toBe(old.boot);
    expect(now.version).toBe(old.version);
  });

  it("a subscriber that throws never stops the job", async () => {
    const t = await start();
    const { job } = await begin(t);
    let calls = 0;
    t.app.research!.subscribe(job.id, () => {
      calls++;
      throw new Error("a broken subscriber");
    });
    const seen: string[] = [];
    t.app.research!.subscribe(job.id, () => seen.push(t.app.research!.get(job.id)!.status));
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await statusIs(t.app, job.id, "done");
    expect(calls).toBeGreaterThan(2);
    // The others still heard every change.
    expect(seen).toContain("researching");
    expect(seen.at(-1)).toBe("done");
  });

  it("a cancel that cannot be saved is refused and the job goes on (never stopped while still planning)", async () => {
    const script = held((x) =>
      x.startsWith(TURN_MARK.plan) ? [{ gate: "cancel-hold-232" }, ...(researchSteps(x) ?? [])] : undefined,
    );
    const t = await start({ script });
    const { job } = await begin(t);
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.plan)), "the plan step");
    const f = failingWrites();
    f.on = true;
    const refused = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`, {});
    f.on = false;
    expect(refused.statusCode).toBe(409);
    expect(t.app.research!.get(job.id)!.status).toBe("planning");
    // Its steps were not stopped: the plan arrives (the default plan after the gate).
    releaseGate("cancel-hold-232");
    await statusIs(t.app, job.id, "awaiting_approval");
    // A cancel that is saved stops it.
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`, {});
    expect(ok.statusCode).toBe(200);
    expect(t.app.research!.get(job.id)!.status).toBe("cancelled");
  });

  const LABELS =
    /^(검색 중 · \d+번째 검색|페이지 읽는 중 · \d+번째 페이지|페이지에서 찾는 중|파일 검색 중|파일 읽는 중)$/;

  it("labels are fixed phrases and counts only: no words, titles, file names, URLs or hosts", () => {
    const counts = { search: 3, fetch: 2 };
    const at = (name: string) => {
      const a = activityOf(`${P}${name}`, 1, counts);
      return a && shown(a)?.label;
    };
    expect(at("web_search")).toBe("검색 중 · 3번째 검색");
    expect(at("web_fetch")).toBe("페이지 읽는 중 · 2번째 페이지");
    expect(at("web_find")).toBe("페이지에서 찾는 중");
    expect(at("file_search")).toBe("파일 검색 중");
    expect(at("file_read")).toBe("파일 읽는 중");
    expect(at("file_list")).toBe("파일 읽는 중");
    expect(at("cite")).toBeUndefined();
    expect(at("file_cite")).toBeUndefined();
    expect(at("memory_list")).toBeUndefined();
    // Whatever the counts, every label is one of the fixed ones, and short.
    for (const name of ["web_search", "web_fetch", "web_find", "file_search", "file_read"])
      for (const n of [0, 1, 12, 999_999, -5, Number.NaN, 2.7]) {
        const l = shown(activityOf(`${P}${name}`, 1, { search: n, fetch: n }))!.label;
        expect(l).toMatch(LABELS);
        expect(Array.from(l).length).toBeLessThanOrEqual(40);
      }
    // The shared pattern (the schema's, the page's) is the same set, with bounded counts.
    for (const l of [
      "검색 중 · 3번째 검색",
      "페이지 읽는 중 · 2번째 페이지",
      "페이지에서 찾는 중",
      "파일 검색 중",
      "파일 읽는 중",
    ])
      expect(l).toMatch(ACTIVITY_LABEL);
    expect("읽는 중: example.test").not.toMatch(ACTIVITY_LABEL);
  });

  it("a line that is not valid goes out as none (never breaking the job)", () => {
    expect(shown({ kind: "fetch", label: "x".repeat(300), at: 1 })).toBeNull();
    expect(shown({ kind: "fetch", label: "읽는 중: example.org", at: 1 })).toBeNull();
    expect(shown({ kind: "nope", label: "파일 읽는 중", at: 1 } as never)).toBeNull();
    expect(shown({ kind: "file", label: "파일 읽는 중", at: 1 })).toEqual({
      kind: "file",
      label: "파일 읽는 중",
      at: 1,
    });
  });

  it("never shows a marker from any tool input — words, URLs, titles, file ids", () => {
    let seed = 232;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let k = 0; k < 200; k++) {
      const M = `MK${Math.floor(rnd() * 1e9)
        .toString(36)
        .toUpperCase()}`;
      const counts = { search: 0, fetch: 0 };
      const calls: { name: string; input: unknown }[] = [
        { name: `${P}web_search`, input: { query: `앞 ${M} 뒤` } },
        { name: `${P}web_fetch`, input: { url: `https://${M}.example.org/${M}?q=${M}#${M}` } },
        { name: `${P}web_find`, input: { sourceId: M, query: M } },
        { name: `${P}file_search`, input: { fileId: M, query: M } },
        { name: `${P}file_read`, input: { fileId: M } },
      ];
      for (const c of calls) {
        if (c.name.endsWith("web_search")) counts.search++;
        if (c.name.endsWith("web_fetch")) counts.fetch++;
        // The input is never even given to the label (its signature has no place for it).
        const l = shown(activityOf(c.name, 1, counts))!.label;
        expect(l).toMatch(LABELS);
        expect(l.toUpperCase()).not.toContain(M);
        expect(JSON.stringify(c.input)).toContain(M);
      }
    }
  });
});

describe("#297: a plan, a checkpoint or a report that cannot be kept ends the job (PR #346 r2)", () => {
  const registered = (v: string) => {
    knownSecrets.add(v);
    closers.push(() => knownSecrets.remove(v));
  };
  const view = async (t: Awaited<ReturnType<typeof start>>, id: string) => {
    const r = await t.api(t.f.cookies.owner, "GET", `/api/research/${id}`);
    expect(r.statusCode, r.body).toBe(200);
    return ResearchJob.parse(r.json());
  };
  const failedNotices = (t: Awaited<ReturnType<typeof start>>) =>
    t.db.$client
      .prepare("select kind from notifications where user_id = ? and kind = 'research_failed'")
      .all(t.f.users.owner.id).length;

  it("a plan the rescrub replaces while it awaits approval: failed (plan_failed), its version up, the card's GET and 승인 as a page sees them, the owner told", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const before = await view(t, job.id);
    expect(before.plan?.subQuestions.length).toBe(2);
    // A value only the plan's structure holds (between its two sub-questions): no field can be masked to take it out.
    registered(`"},{"id":"q2","question":"`);
    await t.app.storedRescrub!.idle();
    const after = await view(t, job.id);
    expect([after.status, after.errorCode, after.plan]).toEqual(["failed", "plan_failed", null]);
    expect(after.version).toBeGreaterThan(before.version);
    // The card renders its failed state (not the plan review), and 승인 is refused as for any ended job.
    const approve = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(approve.statusCode).toBe(409);
    await until(() => failedNotices(t) === 1, "the failure notice");
  });

  it("edits whose plan cannot be stored: 승인 refused and the job failed (plan_failed) — never left waiting", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    // Only a third web sub-question makes it (the plan's structure between the second and the third).
    registered(`"scope":"web"},{"id":"q3"`);
    const subQuestions = ["첫째 질문이에요", "둘째 질문이에요", "셋째 질문이에요"].map((question) => ({
      question,
      scope: "web",
    }));
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, { subQuestions });
    expect(r.statusCode).toBe(409);
    const now = await view(t, job.id);
    expect([now.status, now.errorCode]).toEqual(["failed", "plan_failed"]);
    await until(() => failedNotices(t) === 1, "the failure notice");
  });

  it("a report whose card cannot be stored: the job fails (runtime_error) — no result, no report kept, the card as it was", async () => {
    const t = await start();
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    // A text part's own structure: the card with the report's summary (a text part) can never be stored — nor its
    // `[숨김]` replacement.
    registered('{"type":"text","text":"');
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    await statusIs(t.app, job.id, "failed");
    const end = await view(t, job.id);
    expect([end.status, end.errorCode, end.result]).toEqual(["failed", "runtime_error", null]);
    const artifacts = t.db.$client
      .prepare("select count(*) as n from artifacts where conversation_id = ?")
      .get(conversationId) as { n: number };
    expect(artifacts.n).toBe(0);
    expect(t.app.conversations!.messageById(job.messageId)!.parts).toEqual([
      { type: "research", jobId: job.id },
    ]);
  });
});

describe("#297: the research card's reference (PR #346 r3)", () => {
  const registered = (v: string) => {
    knownSecrets.add(v);
    closers.push(() => knownSecrets.remove(v));
  };

  it("a card that could not keep its job's reference when made: no job, nothing written, the fixed code", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id).id;
    // Only the card part's own structure holds it: the card would be stored as a masked text part.
    registered('[{"type":"research","jobId":"');
    const res = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${c}/research`, {
      text: "10월 반도체 수출을 깊이 조사해 줘",
    });
    expect([res.statusCode, res.json()]).toEqual([500, { error: "secret_blocked" }]);
    expect(t.db.$client.prepare("select count(*) as n from research_jobs").get()).toEqual({ n: 0 });
    expect(t.app.conversations!.messages(c, { limit: 10 })).toEqual([]);
  });

  it("a card a re-mask replaces while its job awaits approval: the job failed (plan_failed) in that write, its version up, the owner told", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const before = t.app.research!.get(job.id)!;
    // A value inside the job's id: the card's reference cannot keep it (an id is never masked in place).
    registered(job.id.slice(0, 13));
    await t.app.storedRescrub!.idle();
    expect(t.app.conversations!.messageById(job.messageId)!.parts).toEqual([
      { type: "text", text: "[숨김]" },
    ]);
    const after = t.app.research!.get(job.id)!;
    expect([after.status, after.errorCode]).toEqual(["failed", "plan_failed"]);
    expect(after.version).toBe(before.version + 1);
    const approve = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(approve.statusCode).toBe(409);
    await until(
      () =>
        t.db.$client
          .prepare("select kind from notifications where user_id = ? and kind = 'research_failed'")
          .all(t.f.users.owner.id).length === 1,
      "the failure notice",
    );
  });
});

describe("#297: the card at the report's finalize, and the one refusal body (PR #346 r4)", () => {
  const registered = (v: string) => {
    knownSecrets.add(v);
    closers.push(() => knownSecrets.remove(v));
  };

  /**
   * A job stopped while writing, with verified notes and no time left to write (its report is made from the notes —
   * no model step): resumed by the next start's `recover()`, it goes straight to the report's finalize.
   */
  async function writingCheckpoint() {
    const db = createTestDb();
    const clock = new ManualClock();
    const t1 = await start({ db, clock });
    const owner = t1.f.users.owner.id;
    const conversationId = t1.app.conversations!.create(owner).id;
    const question = "10월 반도체 수출을 깊이 조사해 줘";
    t1.app.conversations!.append(conversationId, { role: "user", parts: [{ type: "text", text: question }] });
    const jobId = crypto.randomUUID();
    const card = t1.app.conversations!.append(conversationId, {
      role: "assistant",
      parts: [{ type: "research", jobId }],
      runtime: "claude-code",
    });
    const body = "가나다 신문은 10월 반도체 수출이 32% 증가했다고 보도했어요. 업계도 같은 흐름이라고 봤어요.";
    const page = new SourceStore(db).addPage(
      { userId: owner, conversationId, runId: `research:${jobId}:q1` },
      {
        url: "https://news.example/297",
        finalUrl: "https://news.example/297",
        title: "수출 기사",
        site: "news.example",
        contentType: "text/html",
        body,
        truncated: false,
      },
    )!;
    const store = new ResearchStore(db);
    store.create({
      id: jobId,
      conversationId,
      ownerId: owner,
      messageId: card.id,
      question,
      fileIds: [],
      backend: "claude",
    });
    const quote = "10월 반도체 수출이 32% 증가했다고 보도했어요";
    store.update(jobId, {
      status: "writing",
      plan: {
        title: "10월 반도체 수출 조사",
        subQuestions: [
          { id: "q1", question: "10월 반도체 수출 증가율은 얼마인가", scope: "web" },
          { id: "q2", question: "수출 증가의 배경은 무엇인가", scope: "web" },
        ],
        estimateMinutes: 10,
        backend: "claude",
      },
      state: {
        stage: "write",
        round: 0,
        reflected: 0,
        timedOut: false,
        scopes: ["web"],
        questions: [
          {
            id: "q1",
            question: "10월 반도체 수출 증가율은 얼마인가",
            scope: "web",
            round: 0,
            status: "done",
            sources: 1,
            dropped: 0,
            found: [
              {
                id: "n1",
                claim: "10월 반도체 수출은 32% 늘었다",
                quote,
                sourceId: page.id,
                title: "수출 기사",
              },
            ],
          },
        ],
      },
      approvedAt: clock.now(),
      deadlineAt: clock.now(),
    });
    await t1.app.close();
    const resume = () => start({ db, clock, family: false });
    const reports = () =>
      (
        db.$client
          .prepare("select count(*) as n from artifacts where conversation_id = ?")
          .get(conversationId) as {
          n: number;
        }
      ).n;
    return { db, jobId, cardId: card.id, resume, reports };
  }

  it("a value spanning the card and its summary: the finalize keeps nothing — failed (runtime_error), no result, no report, the card as it was", async () => {
    // As it goes with nothing in the way: done, the card kept, one report.
    const ok = await writingCheckpoint();
    registered("UNRELATED297zz");
    const t1 = await ok.resume();
    const done = await statusIs(t1.app, ok.jobId, "done", "failed");
    expect([done.status, ok.reports()]).toEqual(["done", 1]);
    expect(t1.app.conversations!.messageById(ok.cardId)!.parts[0]).toEqual({
      type: "research",
      jobId: ok.jobId,
    });
    // The card and the report's summary side by side make it: stored, the card's reference would be a masked part.
    const w = await writingCheckpoint();
    registered('"},{"type":"text","text":"**깊이 조사 보고서');
    const t2 = await w.resume();
    const end = await statusIs(t2.app, w.jobId, "done", "failed");
    expect([end.status, end.errorCode, end.result]).toEqual(["failed", "runtime_error", null]);
    expect(w.reports()).toBe(0);
    expect(t2.app.conversations!.messageById(w.cardId)!.parts).toEqual([
      { type: "research", jobId: w.jobId },
    ]);
  });

  it("the research start's refusal and the response hook's: one maker — the same answer, empty once the fixed body itself holds a value", async () => {
    const t = await start();
    const conversationId = t.app.conversations!.create(t.f.users.owner.id).id;
    // A card stored before: its messages' answer holds the card's structure once that is a known value.
    t.app.conversations!.append(conversationId, {
      role: "assistant",
      parts: [{ type: "research", jobId: "r-297" }],
    });
    registered('[{"type":"research","jobId":"');
    const both = async () => {
      const refused = await t.api(
        t.f.cookies.owner,
        "POST",
        `/api/conversations/${conversationId}/research`,
        {
          text: "10월 반도체 수출을 깊이 조사해 줘",
        },
      );
      const hook = await t.api(t.f.cookies.owner, "GET", `/api/conversations/${conversationId}/messages`);
      return [
        [refused.statusCode, refused.body],
        [hook.statusCode, hook.body],
      ];
    };
    expect(await both()).toEqual([
      [500, '{"error":"secret_blocked"}'],
      [500, '{"error":"secret_blocked"}'],
    ]);
    // The fixed body holding a value itself: nothing at all, from both (never masked again into `[숨김]`).
    registered("secret_blocked");
    expect(await both()).toEqual([
      [500, ""],
      [500, ""],
    ]);
    expect(t.db.$client.prepare("select count(*) as n from research_jobs").get()).toEqual({ n: 0 });
  });
});

describe("#242: the card's summary preview — whole sentences within 1,500 characters", () => {
  const LEAD = "보고서 요약 (출처는 보고서에 있어요):";
  const MORE = "요약 전체는 아래 보고서에서 볼 수 있어요.";
  /** The writer's notes as its turn gives them (one JSON object per line). */
  const notesOf = (x: string) =>
    [...x.matchAll(/^\{"note".*\}$/gm)].map((m) => JSON.parse(m[0]) as { quote: string });
  /**
   * The writer's report: `summary()` as its 요약 — each `[c]` there its citation of the 142억 passage (verified, page
   * A) — and one sentence under 증가율 that stays. Its own citations as the default writer makes them.
   */
  const writing = (summary: () => string) =>
    scripted((x) => {
      if (!x.startsWith(TURN_MARK.writer)) return undefined;
      const steps = researchSteps(x)!;
      const c = `[${notesOf(x).findIndex((n) => n.quote.includes("142억")) + 1}]`;
      steps[steps.length - 1] = {
        text: `## 요약\n\n${summary().replaceAll("[c]", c)}\n\n## 증가율\n\n가나다 신문은 32% 증가로 보도했어요${c}.`,
      };
      return steps;
    });
  /** A sentence of `n` characters once its marker is out: `n - 1` of `ch`, its citation, a period — and as shown. */
  const cited = (n: number, ch: string) => `${ch.repeat(n - 1)}[c].`;
  /** As the card shows it: plain text, the marker out. */
  const shown = (n: number, ch: string) => `${ch.repeat(n - 1)}.`;
  /** A job of the owner run to its report: the card message's text, the report, and where they are. */
  const done = async (t: Awaited<ReturnType<typeof start>>) => {
    const { conversationId, job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    const row = await statusIs(t.app, job.id, "done");
    const result = JSON.parse(row.result!) as { artifactId: string; citations: number; removed: number };
    const parts = t.app.conversations!.messageById(job.messageId)!.parts as MessagePart[];
    // Round 4: the preview is a text part of its own marked `plain` (shown as written), right after the markdown
    // line that leads it; the lines around it are markdown.
    const texts = parts.filter((p): p is Extract<MessagePart, { type: "text" }> => p.type === "text");
    const at = texts.findIndex((p) => p.plain);
    expect(texts.filter((p) => p.plain).length).toBeLessThanOrEqual(1);
    if (at >= 0) {
      expect(at).toBe(1);
      expect(texts[0]!.text.endsWith(`\n\n${LEAD}`)).toBe(true);
    }
    return {
      conversationId,
      messageId: job.messageId,
      parts,
      head: `**깊이 조사 보고서**를 만들었어요 — 하위 질문 2개, 보고서에 인용한 출처 ${result.citations}개, 확인하지 못해 뺀 문장 ${result.removed}개.`,
      /** The card's text parts as the chat copies them (`textOf`: one blank line between parts). */
      text: texts.map((p) => p.text).join("\n\n"),
      /** The plain part (the preview), or "" when there is none. */
      preview: at >= 0 ? texts[at]!.text : "",
      content: t.app.artifacts!.version(result.artifactId, 1)!.content,
      /** The job's own count of the sentences the cleanup removed (#370 compares it on its own). */
      removed: result.removed,
    };
  };
  const CHARS = "가나다라마바사아자차";

  it("C1 · 1,500 characters: the whole summary, no notice", async () => {
    const lengths = [150, ...Array<number>(9).fill(149)];
    const t = await start({
      script: noPlanWait(writing(() => lengths.map((n, i) => cited(n, CHARS[i]!)).join(" "))),
    });
    const r = await done(t);
    const summary = lengths.map((n, i) => shown(n, CHARS[i]!)).join(" ");
    expect(Array.from(summary)).toHaveLength(1500);
    expect(r.text).toBe(`${r.head}\n\n${LEAD}\n\n${summary}`);
  });

  it("C2 · 1,501 characters: the last sentence left out, then the notice", async () => {
    const lengths = [151, ...Array<number>(9).fill(149)];
    const t = await start({ script: writing(() => lengths.map((n, i) => cited(n, CHARS[i]!)).join(" ")) });
    const r = await done(t);
    const nine = lengths
      .slice(0, 9)
      .map((n, i) => shown(n, CHARS[i]!))
      .join(" ");
    expect(r.text).toBe(`${r.head}\n\n${LEAD}\n\n${nine}\n\n${MORE}`);
  });

  it("C2 · nine sentences of 2,100 characters: the first six in the message, all nine in the report", async () => {
    const lengths = [236, 236, 236, 236, 236, 235, 189, 244, 244];
    const t = await start({ script: writing(() => lengths.map((n, i) => cited(n, CHARS[i]!)).join(" ")) });
    const r = await done(t);
    const six = lengths
      .slice(0, 6)
      .map((n, i) => shown(n, CHARS[i]!))
      .join(" ");
    expect(Array.from(six)).toHaveLength(1420);
    expect(r.text).toBe(`${r.head}\n\n${LEAD}\n\n${six}\n\n${MORE}`);
    for (const [i, n] of lengths.entries()) expect(r.content).toContain(`${CHARS[i]!.repeat(n - 1)}[1].`);
  });

  it("C3 · a first sentence longer than 1,500: the notice alone", async () => {
    const t = await start({ script: writing(() => `${cited(1600, "가")} ${cited(20, "나")}`) });
    const r = await done(t);
    expect(r.text).toBe(`${r.head}\n\n${MORE}`);
  });

  it("C4 · the summary's sentences all removed: no preview, no notice — and the report as it always was", async () => {
    const t = await start({
      script: writing(() => "요약 문장에는 인용이 없어요."),
      clock: new ManualClock(),
    });
    const r = await done(t);
    expect(r.text).toBe(r.head);
    const [P] = FIXTURE_PAGES as [FixturePage];
    expect(r.content).toBe(
      [
        "# `10월 반도체 수출 조사`",
        "> 깊이 조사 보고서 · 2026-11-19 · 하위 질문 2개 · 보고서에 인용한 출처 1개",
        "## 증가율\n\n가나다 신문은 32% 증가로 보도했어요[1].",
        `## 출처\n\n1. [\`${P.title}\`](<${P.url}>) — \`${P.site!}\`\n   - \`${RESEARCH_FIXTURE.growth}\``,
        "## 한계\n\n- 서버가 원문과 대조해 확인하지 못한 문장 1개를 보고서에서 뺐어요.\n- 이 보고서는 조사 중에 가져온 공개 웹 페이지와 첨부 파일에서 **원문 구절이 확인된** 내용만 담아요. 확인 시점 이후 바뀐 내용은 반영되지 않아요.",
      ].join("\n\n"),
    );
  });

  it("C5 · a known value near the cut never reaches the message — kept, left out, cut through, or whole only once its markers are out", async () => {
    const registered = (v: string) => {
      knownSecrets.add(v);
      closers.push(() => knownSecrets.remove(v));
      return v;
    };
    // Fixed synthetic values of letters and digits only (round 5): the markdown around them always parses as written
    // (a random `-` or `_` next to `**` would leave the marks as text).
    const [kept, gone] = [registered("keptQ7rK2mLp"), registered("goneW3nH8tJx")];
    const [C, D, A, B, X, Y] = ["Cv9Ls4Qe", "Dk2Pw7Rz", "Am5Tx1Gb", "Bn8Yh3Fu", "Xc6Jq0Ws", "Yt4Mv9Ld"];
    registered(`${C}. ${D}`);
    registered(`${A}. ${B}`);
    registered(`${X}${Y}`);
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    /** No 8 characters in a row of a value (`TAIL_MIN`) in the stored message, its search text or the API's answer. */
    const clean = async (r: Awaited<ReturnType<typeof done>>, values: string[]) => {
      const search = t.db.$client
        .prepare("select search_text as s from messages where id = ?")
        .get(r.messageId) as {
        s: string;
      };
      const api = (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${r.conversationId}/messages`))
        .body;
      for (const hay of [r.text, search.s, api])
        for (const v of values)
          for (let i = 0; i + 8 <= v.length; i++) expect(hay).not.toContain(v.slice(i, i + 8));
    };
    // (가)·(나): one kept in the first sentence (masked whole), one in the sentence the cut leaves out.
    summary = `${kept} ${"가".repeat(200)}[c]. ${gone} ${"나".repeat(1400)}[c].`;
    const a = await done(t);
    expect(a.text).toBe(`${a.head}\n\n${LEAD}\n\n[숨김] ${"가".repeat(200)}.\n\n${MORE}`);
    await clean(a, [kept, gone]);
    // (다): a value with a sentence end in it, where the cut would fall — masked whole before any cut.
    summary = `${"가".repeat(100)}[c] ${C}. ${D} ${"나".repeat(1500)}[c].`;
    const b = await done(t);
    expect(b.text).toBe(`${b.head}\n\n${MORE}`);
    await clean(b, [C, D]);
    // (라): a value whole only once the markers are out (`A[1]. B[1].`): the first sentence ends after A.
    summary = `${"가".repeat(100)}[c]. ${A}[c]. ${B}${"나".repeat(1500)}[c].`;
    const c = await done(t);
    expect(c.text).toBe(`${c.head}\n\n${LEAD}\n\n${"가".repeat(100)}.\n\n${MORE}`);
    await clean(c, [A, B]);
    // (마): a value whole only once the marks are gone (`X**Y**`): the plain text is masked again before the cut.
    // Unmasked, what a reader sees of it is `XY` indeed.
    expect(summaryOf(`## 요약\n\n${X}**${Y}**[1].`)).toBe(`${X}${Y}.`);
    summary = `${X}**${Y}**[c]. ${"나".repeat(1500)}[c].`;
    const e = await done(t);
    expect(e.text).toBe(`${e.head}\n\n${LEAD}\n\n[숨김].\n\n${MORE}`);
    await clean(e, [X, Y]);
  }, 20_000); // Three research runs end to end: over the default under a heavy machine load.

  it("C2·C6 · review round 2's counterexamples D–F, as stored: spaces after a marker, nested emphasis, a padded code span", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    summary = [
      "수출은 [c] __증가__.",
      "- [c] **수출** 증가.",
      "### [c] **수출** 증가.",
      "수출이 늘었다. [c] **수입**도 늘었다[c].",
      "수출이 **늘었다 *[c]***.",
    ].join("\n\n");
    const d = await done(t);
    expect(d.text).toBe(
      `${d.head}\n\n${LEAD}\n\n수출은 증가.\n수출 증가.\n수출 증가.\n수출이 늘었다. 수입도 늘었다.\n수출이 늘었다.`,
    );
    summary = `결과는[c] \` 완료. \` ${"나".repeat(1494)}[c].`;
    const f = await done(t);
    expect(f.text).toBe(`${f.head}\n\n${LEAD}\n\n결과는 완료.\n\n${MORE}`);
  }, 15_000); // Two research runs end to end.

  it("C6 · the preview is a text part marked plain: found by search, read by the runtime and sent as written (round 4)", async () => {
    const preview =
      "수출 증가율은 3.5%였어요. 도구는 Node.js예요. 가격은 1,234원이에요. 기준일은 2026-01-01이에요.";
    const t = await start({ script: writing(() => preview.replaceAll("요.", "요[c].")) });
    const r = await done(t);
    expect(r.parts).toEqual([
      expect.objectContaining({ type: "research" }),
      { type: "text", text: `${r.head}\n\n${LEAD}` },
      { type: "text", text: preview, plain: true },
      expect.objectContaining({ type: "artifact_ref" }),
    ]);
    // Conversation search finds the card by what it shows (its words were in no other message or title).
    for (const q of ["3.5%", "Node.js", "1,234원", "2026-01-01"]) {
      const res = await t.api(t.f.cookies.owner, "GET", `/api/conversations?q=${encodeURIComponent(q)}`);
      expect(res.statusCode, q).toBe(200);
      const ids = (res.json() as { items: { id: string }[] }).items.map((c) => c.id);
      expect(ids, q).toContain(r.conversationId);
    }
    // The runtime's context (later turns) reads it as written: no escapes.
    const context = messageText(t.app.conversations!.messageById(r.messageId)!.parts as MessagePart[]);
    expect(context).toContain(preview);
    expect(context).not.toContain("\\");
    // The API hands out the mark (the web draws the part as text; copying it gives it as written).
    const api = await t.api(t.f.cookies.owner, "GET", `/api/conversations/${r.conversationId}/messages`);
    const card = (api.json() as { items: { id: string; parts: MessagePart[] }[] }).items.find(
      (m) => m.id === r.messageId,
    );
    expect(card?.parts).toContainEqual({ type: "text", text: preview, plain: true });
  });

  it("C1·C6 · review rounds 4–5's counterexamples M–Q, as stored: a link GFM finds, code addresses, Unicode spaces, CR", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    summary = [
      "수출은 www&#46;example.org 참고 **증가**[c].",
      "출처는 `https://example.org` 입니다[c].",
      "연락처는 `a@b.org` 입니다[c].",
      "수출이 늘었다&nbsp;[c].",
      "금액&#13;다음 줄[c].",
      "수입이 줄었다\u0085[c].",
      "수입\u0085\u0085증가[c].",
    ].join("\n\n");
    const m = await done(t);
    expect(m.preview).toBe(
      "수출은 www.example.org 참고 증가.\n출처는 https://example.org 입니다.\n연락처는 a@b.org 입니다.\n수출이 늘었다.\n금액\n다음 줄.\n수입이 줄었다.\n수입 증가.",
    );
    expect(m.text).not.toContain(MORE);
    // Exactly 1,500 characters once the no-break space before the marker is gone: whole, no notice.
    summary = `${"가".repeat(1499)}&nbsp;[c].`;
    const o = await done(t);
    expect(o.text).toBe(`${o.head}\n\n${LEAD}\n\n${"가".repeat(1499)}.`);
    // …and once U+0085 (Unicode `White_Space`, not JavaScript's `\s`) before the marker is gone (round 5).
    summary = `${"가".repeat(1499)}\u0085[c].`;
    const q = await done(t);
    expect(q.text).toBe(`${q.head}\n\n${LEAD}\n\n${"가".repeat(1499)}.`);
  }, 20_000); // Three research runs end to end.

  it("C1·C3·C6 · review round 6's counterexample T, as stored: no U+FEFF left since #370 (spec v5)", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    /** The card's plain part as the messages API hands it out ("" when there is none). */
    const sent = async (r: Awaited<ReturnType<typeof done>>) => {
      const api = await t.api(t.f.cookies.owner, "GET", `/api/conversations/${r.conversationId}/messages`);
      const card = (api.json() as { items: { id: string; parts: MessagePart[] }[] }).items.find(
        (m) => m.id === r.messageId,
      );
      const part = card?.parts.find((p) => p.type === "text" && p.plain);
      return part?.type === "text" ? part.text : "";
    };
    // The reviewer's rows 1–3 and a reference before a marker: before a marker, at a line's end, at a line's start.
    // #242 kept and counted each; the report's cleanup takes out those written, the preview what a reference stands for.
    summary = ["수출\uFEFF[c].", "수입\uFEFF[c]", "&#xFEFF;수출[c].", "수입&#xFEFF;[c]."].join("\n\n");
    const a = await done(t);
    const lines = "수출.\n수입\n수출.\n수입.";
    expect(a.preview).toBe(lines);
    expect(await sent(a)).toBe(lines);
    expect(a.text).not.toContain(MORE);
    expect(a.content).toContain("\n\n수출[1].\n\n수입[1]\n\n&#xFEFF;수출[1].\n\n수입&#xFEFF;[1].");
    expect(a.content.includes("\uFEFF")).toBe(false);
    // Row 4: 1,499 characters and the period are 1,500 once the reference's U+FEFF is out — whole (it was 1,501).
    summary = `&#xFEFF;${"가".repeat(1499)}[c].`;
    const b = await done(t);
    expect(b.text).toBe(`${b.head}\n\n${LEAD}\n\n${"가".repeat(1499)}.`);
    expect(await sent(b)).toBe(`${"가".repeat(1499)}.`);
    // A cut after a line whose sentence ended in U+FEFF: that line without it (999 characters, the next one 600).
    summary = `${"가".repeat(999)}\uFEFF[c]\n\n${"나".repeat(599)}[c].`;
    const c = await done(t);
    expect(c.preview).toBe("가".repeat(999));
    expect(await sent(c)).toBe("가".repeat(999));
    expect(c.text).toBe(`${c.head}\n\n${LEAD}\n\n${"가".repeat(999)}\n\n${MORE}`);
  }, 20_000); // Three research runs end to end.

  /** The card's plain part as the messages API hands it out ("" when there is none). */
  const sentPreview = async (t: Awaited<ReturnType<typeof start>>, r: Awaited<ReturnType<typeof done>>) => {
    const api = await t.api(t.f.cookies.owner, "GET", `/api/conversations/${r.conversationId}/messages`);
    const card = (api.json() as { items: { id: string; parts: MessagePart[] }[] }).items.find(
      (m) => m.id === r.messageId,
    );
    const part = card?.parts.find((p) => p.type === "text" && p.plain);
    return part?.type === "text" ? part.text : "";
  };

  it("#370 · C1 · a cited sentence begun with a raw U+FEFF stays without it — none removed in the result, the card or the report", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    summary = "앞이에요[c].\n\n\uFEFF수입[c].";
    const r = await done(t);
    // Each count on its own: the job's result, the card's first line, the report's 한계.
    expect(r.removed).toBe(0);
    expect(r.text).toContain("확인하지 못해 뺀 문장 0개.");
    expect(r.content).toContain("- 서버가 원문과 대조해 확인하지 못한 문장 0개를 보고서에서 뺐어요.");
    // The sentence in the report, its U+FEFF taken out (#370 spec v5) — in the preview neither.
    expect(r.content).toContain("\n\n수입[1].");
    expect(r.content.includes("\uFEFF")).toBe(false);
    expect(r.preview).toBe("앞이에요.\n수입.");
    expect(await sentPreview(t, r)).toBe("앞이에요.\n수입.");
  }, 20_000);

  it("#370 · C4 · lines with nothing that shows are left out of the preview and not counted, as stored", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    // ① 1,499 characters once the U+FEFF line is out: whole, no notice.
    summary = `&#xFEFF;[c]\n\n${"나".repeat(1498)}[c].`;
    const one = await done(t);
    expect(one.preview).toBe(`${"나".repeat(1498)}.`);
    expect(await sentPreview(t, one)).toBe(one.preview);
    expect(one.text).not.toContain(MORE);
    // ② the U+FEFF line between two sentences: out, no notice.
    summary = `앞[c].\n\n&#xFEFF;[c]\n\n${"나".repeat(1495)}[c].`;
    const two = await done(t);
    expect(two.preview).toBe(`앞.\n${"나".repeat(1495)}.`);
    expect(await sentPreview(t, two)).toBe(two.preview);
    expect(two.text).not.toContain(MORE);
    // ③ a U+200B line and ④ a U+FEFF line — a reference, or written — each before a short sentence: out.
    summary =
      "&#x200B;[c]\n\n짧은 문장이에요[c].\n\n&#xFEFF;[c]\n\n또 짧은 문장이에요[c].\n\n\uFEFF[c]\n\n셋째 문장이에요[c].";
    const three = await done(t);
    expect(three.preview).toBe("짧은 문장이에요.\n또 짧은 문장이에요.\n셋째 문장이에요.");
    expect(await sentPreview(t, three)).toBe(three.preview);
  }, 20_000); // Three research runs end to end.

  it("C2·C6 · review round 3's counterexamples G–L, as stored: plain text, nothing of the markdown left", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    summary = [
      "수출은 **[c] 증가**.",
      "- [c]수출 증가.",
      "### [c]수출 증가.",
      "수출은 **![](https://example.org/a[c])** 증가[c].",
      "수출이 **[c]&#32;** 늘었다.",
    ].join("\n\n");
    const g = await done(t);
    expect(g.text).toBe(
      `${g.head}\n\n${LEAD}\n\n수출은 증가.\n수출 증가.\n수출 증가.\n수출은 🖼 그림 증가.\n수출이 늘었다.`,
    );
    summary = `결과는[c] [완료&#46;](https://example.org) ${"나".repeat(1494)}[c].`;
    const k = await done(t);
    expect(k.text).toBe(`${k.head}\n\n${LEAD}\n\n결과는 완료.\n\n${MORE}`);
    summary = `결과는[c] \`  완료.  \` ${"나".repeat(1494)}[c].`;
    const l = await done(t);
    expect(l.text).toBe(`${l.head}\n\n${LEAD}\n\n결과는 완료.\n\n${MORE}`);
  }, 20_000); // Three research runs end to end.

  it("C2·C6 · review round 1's counterexamples A–C, as stored: code at a sentence end, a marker-only emphasis, a sub-heading", async () => {
    let summary = "";
    const t = await start({ script: writing(() => summary) });
    const long = `${"나".repeat(1494)}[c].`;
    summary = `결과는[c] \`완료.\` ${long}`;
    const a = await done(t);
    expect(a.text).toBe(`${a.head}\n\n${LEAD}\n\n결과는 완료.\n\n${MORE}`);
    summary = `수출이 늘었다 **[c]**. ${long}`;
    const b = await done(t);
    expect(b.text).toBe(`${b.head}\n\n${LEAD}\n\n수출이 늘었다.\n\n${MORE}`);
    summary = `${"가".repeat(1479)}[c].\n\n### 수출이 늘었다[c]. 수입도 계속해서 늘었다[c].\n\n본문은 이어져요[c].`;
    const c = await done(t);
    expect(c.text).toBe(`${c.head}\n\n${LEAD}\n\n${"가".repeat(1479)}.\n수출이 늘었다.\n\n${MORE}`);
  }, 20_000); // Three research runs end to end.
});

describe("#243: an owner's action that cannot be saved is refused, nothing changed", () => {
  const failedNotices = (t: Awaited<ReturnType<typeof start>>) =>
    t.app.notifications!.list(t.f.users.owner.id).items.filter((n) => n.kind === "research_failed").length;
  /** The sub-researchers wait at `gate` (a retry of a weak sub-question goes at once). */
  const holding = (gate: string) =>
    scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && !x.includes(RETRY_MARK)
        ? [{ gate }, ...(researchSteps(x) ?? [])]
        : undefined,
    );
  const running = async (t: Awaited<ReturnType<typeof start>>) => {
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    await until(() => t.counting.active === 2, "two running sub-researchers");
    return job;
  };

  it("C7 · a stop that cannot be saved: 409, the job as it was, its steps going on to the report", async () => {
    const logs = logCapture();
    const t = await start({ script: noPlanWait(holding("c7-run")), logStream: logs.stream });
    const job = await running(t);
    const before = t.app.research!.get(job.id)!;
    const f = failingWrites();
    f.on = true;
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    f.on = false;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_state" });
    expect(f.refused).toBe(1);
    const after = t.app.research!.get(job.id)!;
    expect([after.status, after.version, after.endedAt]).toEqual(["researching", before.version, null]);
    expect(t.counting.active).toBe(2);
    releaseGate("c7-run");
    await statusIs(t.app, job.id, "done");
    expect(failedNotices(t)).toBe(0);
    expect(logs.lines.filter((l) => l.msg === "research.stopped")).toHaveLength(0);
  }, 20_000); // 3.0–5.3 s on the CI's runners (5 s was the default): the cause stays with #325

  it("C7 · while planning too: refused, still planning — and the plan arrives", async () => {
    const logs = logCapture();
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.plan) ? [{ gate: "c7-plan" }, ...(researchSteps(x) ?? [])] : undefined,
    );
    const t = await start({ script, logStream: logs.stream });
    const { job } = await begin(t);
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.plan)), "the plan step");
    const before = t.app.research!.get(job.id)!;
    const f = failingWrites();
    f.on = true;
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    f.on = false;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_state" });
    const after = t.app.research!.get(job.id)!;
    expect([after.status, after.version, after.endedAt]).toEqual(["planning", before.version, null]);
    releaseGate("c7-plan");
    await statusIs(t.app, job.id, "awaiting_approval");
    expect(failedNotices(t)).toBe(0);
    expect(logs.lines.filter((l) => l.msg === "research.stopped")).toHaveLength(0);
  });

  it("C7 · while planning, once the database writes again, the next stop is saved: 200, one notice", async () => {
    const logs = logCapture();
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.plan) ? [{ gate: "c7-plan-again" }, ...(researchSteps(x) ?? [])] : undefined,
    );
    const t = await start({ script, logStream: logs.stream });
    const { job } = await begin(t);
    await until(() => t.counting.turns.some((x) => x.startsWith(TURN_MARK.plan)), "the plan step");
    const f = failingWrites();
    f.on = true;
    expect((await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`)).statusCode).toBe(409);
    f.on = false;
    expect(t.app.research!.get(job.id)!.status).toBe("planning");
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ResearchJob.parse(ok.json()).status).toBe("stopped");
    await t.app.research!.idle();
    expect(t.app.research!.get(job.id)!.status).toBe("stopped");
    expect(failedNotices(t)).toBe(1);
    expect(logs.lines.filter((l) => l.msg === "research.stopped")).toHaveLength(1);
  });

  it("C7 · once the database writes again, the next stop of the still running job is saved: 200, one notice", async () => {
    const logs = logCapture();
    const t = await start({ script: holding("c7-again"), logStream: logs.stream });
    const job = await running(t);
    const f = failingWrites();
    f.on = true;
    expect((await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`)).statusCode).toBe(409);
    f.on = false;
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ResearchJob.parse(ok.json()).status).toBe("stopped");
    await until(() => t.counting.active === 0, "the sub-researchers to stop");
    await t.app.research!.idle();
    expect(failedNotices(t)).toBe(1);
    expect(logs.lines.filter((l) => l.msg === "research.stopped")).toHaveLength(1);
  });

  it("C8 · an answer that cannot be saved: 409, still clarifying, no plan turn; sent again, it plans with it", async () => {
    const logs = logCapture();
    const t = await start({ logStream: logs.stream });
    const { job } = await begin(t, "모호한 질문이에요");
    await statusIs(t.app, job.id, "clarifying");
    await t.app.research!.idle();
    const before = t.app.research!.get(job.id)!;
    const plans = () => t.counting.turns.filter((x) => x.startsWith(TURN_MARK.plan));
    const n = plans().length;
    const f = failingWrites();
    f.on = true;
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/clarify`, {
      answer: "2026년 10월",
    });
    f.on = false;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_state" });
    await t.app.research!.idle();
    const after = t.app.research!.get(job.id)!;
    expect([after.status, after.clarifyAnswer, after.version]).toEqual(["clarifying", null, before.version]);
    expect(plans().length - n).toBe(0);
    expect(logs.lines.filter((l) => l.msg === "research.failed")).toHaveLength(0);
    const again = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/clarify`, {
      answer: "2026년 10월",
    });
    expect(again.statusCode, again.body).toBe(200);
    await statusIs(t.app, job.id, "awaiting_approval");
    expect(plans().length - n).toBe(1);
    expect(plans().at(-1)).toContain("사용자의 답: 2026년 10월");
  });

  it("C9 · a late stop and a late answer are refused with nothing changed", async () => {
    // The sub-researchers wait at c9-run; the plan made with the answer waits at c9-plan (the job held in planning).
    const script = scripted((x) =>
      x.startsWith(TURN_MARK.subagent) && !x.includes(RETRY_MARK)
        ? [{ gate: "c9-run" }, ...(researchSteps(x) ?? [])]
        : x.startsWith(TURN_MARK.plan) && x.includes("사용자의 답:")
          ? [{ gate: "c9-plan" }, ...(researchSteps(x) ?? [])]
          : undefined,
    );
    const t = await start({ script });
    const job = await running(t);
    expect((await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`)).statusCode).toBe(200);
    const stopped = t.app.research!.get(job.id)!;
    const late = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/stop`);
    expect(late.statusCode).toBe(409);
    expect(late.json()).toEqual({ error: "research_state" });
    expect(t.app.research!.get(job.id)).toEqual(stopped);
    await t.app.research!.idle();
    const q = await begin(t, "모호한 질문이에요");
    await statusIs(t.app, q.job.id, "clarifying");
    const first = await t.api(t.f.cookies.owner, "POST", `/api/research/${q.job.id}/clarify`, {
      answer: "2026년 10월",
    });
    expect(first.statusCode, first.body).toBe(200);
    await until(
      () =>
        t.counting.turns.some((x) => x.startsWith(TURN_MARK.plan) && x.includes("사용자의 답: 2026년 10월")),
      "the plan turn with the answer",
    );
    const planning = t.app.research!.get(q.job.id)!;
    expect([planning.status, planning.clarifyAnswer]).toEqual(["planning", "2026년 10월"]);
    const second = await t.api(t.f.cookies.owner, "POST", `/api/research/${q.job.id}/clarify`, {
      answer: "2025년",
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "research_state" });
    expect(t.app.research!.get(q.job.id)).toEqual(planning);
    releaseGate("c9-plan");
    await statusIs(t.app, q.job.id, "awaiting_approval");
  }, 15_000); // Two research jobs in a row.

  it("C9 · an approval that cannot be saved: 409 and the whole job as it was; then approved", async () => {
    const t = await start();
    const { job } = await begin(t);
    await statusIs(t.app, job.id, "awaiting_approval");
    await t.app.research!.idle();
    const before = t.app.research!.get(job.id)!;
    const f = failingWrites();
    f.on = true;
    const r = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    f.on = false;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "research_state" });
    expect(t.app.research!.get(job.id)).toEqual(before);
    const ok = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/approve`, {});
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ResearchJob.parse(ok.json()).status).toBe("researching");
  });
});
