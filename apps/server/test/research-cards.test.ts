import crypto from "node:crypto";
import path from "node:path";
import { Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { CSRF_HEADER, ResearchJob, type ArtifactDetail, type MessagePart } from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { ManualClock } from "../src/research/clock.js";
import { RETRY_MARK, TURN_MARK } from "../src/research/prompts.js";
import {
  RuntimeRegistry,
  type RuntimeEvent,
  type RuntimeSession,
  type StartContext,
} from "../src/runtime/adapter.js";
import { fixtureWebWorker, FIXTURE_PAGES, type FixturePage } from "../src/runtime/fake-citations.js";
import { SourceStore } from "../src/web/sources.js";
import { RESEARCH_FIXTURE, researchSteps } from "../src/runtime/fake-research.js";
import { ResearchStore } from "../src/research/store.js";
import { summaryOf } from "../src/research/engine.js";
import { FakeRuntime, releaseGate, type FakeScript, type FakeStep } from "../src/runtime/fake.js";
import { createFamily, shareWithShared } from "./helpers/permission-matrix.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { knownSecrets } from "../src/secrets/known.js";
import { messageText } from "../src/runtime/context.js";
import {
  closers,
  tmp,
  stubProxy,
  MIN,
  A,
  Counting,
  scripted,
  start,
  until,
  statusIs,
  begin,
  sourcesOf,
  failingWrites,
  slowNotes,
} from "./helpers/research.js";

/**
 * 깊이 조사: review rounds 1 and 3 (#212), what a card cannot keep, and its summary preview (#297, #242, #243).
 * A file of its own (#325): each app a file makes leaves values in the process's known-secret registry, and every text a
 * job stores is scanned for all of them — the later a test in its file, the slower.
 */

/** `script` without the planning turn's fixed wait, for a test that only waits for the plan. */
const noPlanWait =
  (script: FakeScript): FakeScript =>
  (input, memory) => {
    const steps = script(input, memory);
    return input.text.trim().startsWith(TURN_MARK.plan) ? steps.filter((s) => !("delayMs" in s)) : steps;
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
  });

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
