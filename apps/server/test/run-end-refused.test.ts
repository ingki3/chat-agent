import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { CSRF_HEADER, type MessagePart, type Run, type StreamEvent } from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry, type RuntimeAdapter, type RuntimeEvent } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, type FakeScript } from "../src/runtime/fake.js";
import { RunBusyError, RunManager } from "../src/runtime/runs.js";
import { loadFixtures, replayWorker } from "./helpers/finance-replay.js";
import { createFamily, shareWithShared, type Who } from "./helpers/permission-matrix.js";
import { refuseEnd, type EndWrite } from "./helpers/refuse-end.js";

/**
 * #280: the write that ends a run is refused (a full disk, a locked database). The run ends as failed, the text stored
 * so far stays, and the conversation is never left locked: at once when storage works again, else at its owner's next
 * status poll, stop or question. The writes are refused by triggers on the in-memory database.
 */
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const exchanges = loadFixtures()
  .filter((f) => ["us_quote-saturday", "kr_quote-saturday"].includes(f.name))
  .flatMap((f) => f.fixture.exchanges);
const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");
/** An answer both source notes are due for: finance tools, then a citation number nothing backs. */
const both: FakeScript = (input, memory) =>
  input.text === "both"
    ? [...defaultScript({ ...input, text: "/finance" }, memory), { text: " 끝글[1]." }]
    : defaultScript(input, memory);

/** Says a little, then never ends and cannot be interrupted: only the grace period ends its run. */
const stuck: RuntimeAdapter = {
  id: "claude-code",
  capabilities: () => ({
    models: [{ id: "stuck", label: "Stuck", efforts: [] }],
    canSwitchModelInSession: false,
    canResume: false,
    usesTools: false,
  }),
  start: async () => ({
    externalSessionId: "stuck",
    setModel: async () => {},
    close: async () => {},
    turn: () => ({
      events: (async function* (): AsyncGenerator<RuntimeEvent> {
        yield { type: "text_delta", text: "부분 응답" };
        await new Promise(() => {});
      })(),
      interrupt: () => Promise.reject(new Error("cannot interrupt")),
    }),
  }),
  resume: () => Promise.reject(new Error("no")),
};

async function until(ok: () => boolean) {
  const end = Date.now() + 4000; // within vitest's 5 s: a run never let go fails here, by name
  while (!ok() && Date.now() < end) await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
}
const types = (p: readonly { type: string }[]) => p.map((x) => x.type);
const count = (p: readonly { type: string }[], t: string) => p.filter((x) => x.type === t).length;

async function start(
  o: { adapter?: RuntimeAdapter | null; flushMs?: number; how?: "abort" | "rollback" } = {},
) {
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  if (o.adapter !== null) runtimes.register(o.adapter ?? new FakeRuntime({ script: both }));
  const lines: string[] = [];
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logStream: new Writable({ write: (c, _e, cb) => (lines.push(String(c)), cb()) }),
    runtimes,
    runs: { flushMs: o.flushMs ?? 0, interruptGraceMs: 30 },
    mcp: {
      skills: [SELFTEST_SKILL],
      egress: () => ({
        endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
        close: async () => {},
      }),
      finance: { worker: replayWorker(exchanges).worker, now: () => SATURDAY },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const runs = app.runs!;
  const store = app.conversations!;
  const id = store.create(f.users.owner.id).id;
  const end = refuseEnd(app, db, o.how);
  const as = (who: Exclude<Who, "anon">) => {
    const headers = { host: "localhost:3000", cookie: f.cookies[who] };
    const post = (url: string, payload: object = {}, extra: Record<string, string> = {}) =>
      app.inject({
        method: "POST",
        url,
        headers: { ...headers, origin: "http://localhost:3000", [CSRF_HEADER]: "1", ...extra },
        payload,
      });
    return {
      poll: () => app.inject({ url: `/api/conversations/${id}/active-run`, headers }),
      run: (runId: string) => app.inject({ url: `/api/runs/${runId}`, headers }),
      events: (runId: string) => app.inject({ url: `/api/runs/${runId}/events`, headers }),
      stop: (runId: string) => post(`/api/runs/${runId}/interrupt`),
      send: (body: object, extra?: Record<string, string>) =>
        post(`/api/conversations/${id}/messages`, body, extra),
      research: () => post(`/api/conversations/${id}/research`, { text: "조사해줘" }),
    };
  };
  const owner = as("owner");
  /** A question sent through the API, its run's row. */
  const ask = async (text = "both", extra?: Record<string, string>) => {
    const r = await owner.send({ text }, extra);
    expect(r.statusCode, r.body).toBe(201);
    return r.json<{ run: Run }>().run;
  };
  /** A question begun without the API: nothing of its run has been executed yet. */
  const begin = (userId = f.users.owner.id) =>
    runs.begin({
      conversationId: id,
      userId,
      prepare: () => ({
        user: store.append(id, { role: "user", parts: [{ type: "text", text: "질문" }] }),
        assistant: store.append(id, { role: "assistant", parts: [], status: "pending" }),
      }),
    }).run;
  const parts = (r: Pick<Run, "assistantMessageId">) =>
    store.messageById(r.assistantMessageId)!.parts as MessagePart[];
  const events = (r: Pick<Run, "id">) => runs.eventsAfter(r.id, -1).map((e) => e.data);
  /** [answer, run, code] as stored. */
  const state = (r: Pick<Run, "id" | "assistantMessageId">) => {
    const row = runs.get(r.id)!;
    return [store.messageById(r.assistantMessageId)!.status, row.status, row.errorCode];
  };
  const idle = () => until(() => runs.liveCount() === 0);
  const logged = () =>
    lines
      .join("")
      .split("\n")
      .filter((l) => l.includes("run.settle_failed"))
      .map((l) => JSON.parse(l) as object);
  return { app, db, f, id, runs, end, as, owner, ask, begin, parts, events, state, idle, logged };
}
const FAILED = ["error", "failed", "runtime_error"];

/** The answer a client builds from the stored events alone (web `chat/stream.ts`): the types of its parts. */
function replayed(events: StreamEvent[]): string[] {
  const parts: string[] = [];
  for (const e of events)
    if (e.type === "delta") {
      if (parts[e.partIndex] !== "text") parts.splice(e.partIndex, 0, "text");
    } else if (e.type === "tool_start") parts.push("tool_call");
    else if (e.type === "tool_end") parts.push("tool_result");
    else if (e.type === "part_update") parts[e.partIndex] = e.part.type;
  return parts;
}

describe("a write at the run's end refused once", () => {
  for (const how of ["abort", "rollback"] as const)
    for (const k of ["parts", "status", "done", "run"] as const)
      it(`${k} (${how}): failed at once, the text and its sources kept, the next question is answered`, async () => {
        const t = await start({ how });
        t.end.left.set(k, 1);
        const run = await t.ask();
        const live: string[] = [];
        let closed = false;
        t.runs.subscribe(
          run.id,
          (_s, e) => live.push(e.type),
          () => (closed = true),
        );
        await t.idle();
        expect(t.end.refused).toEqual([k]);
        expect(t.state(run)).toEqual(FAILED);
        const parts = t.parts(run);
        expect(parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("")).toContain("끝글[1].");
        expect([count(parts, "finance_note"), count(parts, "citation_note")]).toEqual([1, 1]);
        const events = t.events(run);
        expect(events.slice(-2)).toMatchObject([
          { type: "error", code: "runtime_error" },
          { type: "done", status: "error" },
        ]);
        expect([count(events, "error"), count(events, "done")]).toEqual([1, 1]);
        expect(replayed(events)).toEqual(types(parts.filter((p) => p.type !== "reasoning")));
        // The end that was undone never went out; the stream closed, so the client asks again.
        expect(live.filter((x) => x === "error" || x === "done")).toEqual([]);
        expect(closed).toBe(true);
        expect(t.logged()).toEqual([
          expect.objectContaining({ msg: "run.settle_failed", runId: run.id, err: expect.anything() }),
        ]);
        const next = await t.ask("안녕");
        await t.idle();
        expect(t.state(next)).toEqual(["complete", "done", null]);
      });

  it("the last text never stored, its save refused: no source twice, no source over the text", async () => {
    const t = await start({ flushMs: 1e9 });
    t.end.left.set("parts", 1);
    const run = await t.ask();
    await t.idle();
    expect(t.state(run)).toEqual(FAILED);
    for (const kind of ["finance_note", "citation_note"])
      expect(count(t.parts(run), kind)).toBeLessThanOrEqual(1);
    const shown = replayed(t.events(run));
    expect(
      ["text", "finance_note", "citation_note"].map((k) =>
        count(
          shown.map((type) => ({ type })),
          k,
        ),
      ),
    ).toEqual([1, 1, 1]);
  });

  it("only a source's event refused: as before — the run is done, both sources in the stored answer", async () => {
    const t = await start({ how: "rollback" });
    t.end.left.set("note", 1);
    const run = await t.ask();
    await t.idle();
    expect(t.end.refused).toEqual(["note"]);
    expect(t.state(run)).toEqual(["complete", "done", null]);
    expect([count(t.parts(run), "finance_note"), count(t.parts(run), "citation_note")]).toEqual([1, 1]);
  });

  it("a save refused before the end keeps its own code (db_error)", async () => {
    const t = await start();
    let n = 1;
    t.db.$client.function("once", { deterministic: false }, () => (n-- > 0 ? 1 : 0));
    t.db.$client.exec(
      "create temp trigger mid before update of parts on messages begin select case when once() then raise(abort, 'x') end; end",
    );
    const run = await t.ask();
    await t.idle();
    expect(t.state(run)).toEqual(["error", "failed", "db_error"]);
    expect(t.logged()).toEqual([]);
  });

  it("a deep research can be started after it", async () => {
    const t = await start();
    t.end.left.set("run", 1);
    await t.ask();
    await t.idle();
    const r = await t.owner.research();
    expect(r.statusCode, r.body).toBe(201);
  });
});

describe("a run with nothing to run it with (PR #447 review 1)", () => {
  const without = {
    no_runtime: () => null,
    no_connection: () => new FakeRuntime({ needsConnection: true }),
  };
  for (const [code, adapter] of Object.entries(without)) {
    for (const how of ["abort", "rollback"] as const) {
      for (const k of ["status", "error", "done", "run"] as const)
        it(`${code}, ${k} refused once (${how}): the question and its failed answer stay`, async () => {
          const t = await start({ adapter: adapter(), how });
          t.end.left.set(k, 1);
          const key = { "idempotency-key": "k-12345678" };
          const sent = await t.owner.send({ text: "질문" }, key);
          expect(sent.statusCode, sent.body).toBe(201);
          expect(t.end.refused).toEqual([k]);
          const run = sent.json<{ run: Run }>().run;
          expect(run).toMatchObject({ status: "failed", errorCode: "runtime_error" });
          expect(sent.json().assistant).toMatchObject({ status: "error" });
          expect(t.state(run)).toEqual(FAILED);
          expect(t.events(run)).toMatchObject([
            { type: "error", code: "runtime_error" },
            { type: "done", status: "error" },
          ]);
          expect(t.logged()).toHaveLength(1);
          // The same key: that run again, nothing written twice. Another question: a run of its own.
          const again = await t.owner.send({ text: "질문" }, key);
          expect([again.statusCode, again.json().run.id]).toEqual([200, run.id]);
          expect(t.app.conversations!.messages(t.id, { limit: 50 })).toHaveLength(2);
          expect(t.state(await t.ask("다음"))).toEqual(["error", "failed", code]);
        });

      it(`${code}, refused on and on (${how}): never started, 409, then the owner's poll ends it`, async () => {
        const t = await start({ adapter: adapter(), how });
        t.end.left.set("run", Infinity);
        const run = await t.ask("질문");
        await new Promise((r) => setTimeout(r, 20));
        expect(t.state(run)).toEqual(["pending", "queued", null]);
        expect(t.runs.liveCount()).toBe(0);
        expect((await t.owner.send({ text: "다음" })).statusCode).toBe(409);
        t.end.left.clear();
        expect((await t.owner.poll()).json().run).toBeNull();
        expect(t.state(run)).toEqual(FAILED);
      });
    }

    it(`${code}: a server that died before the end was written — the next start fails it (server_restart)`, async () => {
      const t = await start({ adapter: adapter() });
      t.end.left.set("run", Infinity);
      const run = await t.ask("질문");
      t.end.left.clear();
      new RunManager(t.db, t.app.conversations!, new RuntimeRegistry(), t.app.appEvents).recover();
      expect(t.state(run)).toEqual(["error", "failed", "server_restart"]);
    });
  }
});

describe("the runtime's session after a refused end (PR #447 review 1)", () => {
  for (const k of ["parts", "run"] as const)
    it(`${k}: not resumed — the next question starts from the stored history`, async () => {
      const adapter = new FakeRuntime({ script: () => [{ text: "저장되지 않은 답" }] });
      const t = await start({ adapter, flushMs: 1e9 });
      t.end.left.set(k, 1);
      const run = await t.ask("하나");
      await t.idle();
      expect(t.state(run)).toEqual(FAILED);
      const stored = types(t.parts(run)).includes("text");
      expect(stored).toBe(k === "run");
      await t.ask("둘");
      await t.idle();
      expect(adapter.resumed).toBe(0);
      expect(adapter.turnLog[1]!.before.map((m) => m.text)).toEqual(
        stored ? ["하나", "저장되지 않은 답"] : ["하나"],
      );
      // An answer stored as usual: its session goes on.
      await t.ask("셋");
      await t.idle();
      expect(adapter.resumed).toBe(1);
    });
});

describe("the end as a client sees it", () => {
  it("at `done` the run's row is over already", async () => {
    const t = await start();
    const run = await t.ask();
    const at: unknown[] = [];
    t.runs.subscribe(
      run.id,
      (_s, e) => e.type === "done" && at.push(t.state(run)),
      () => {},
    );
    await t.idle();
    expect(at).toEqual([["complete", "done", null]]);
  });

  it("a run still answering is not touched by its owner's poll or question", async () => {
    const t = await start({ adapter: stuck });
    const run = await t.ask("질문");
    await until(() => t.parts(run).length > 0);
    expect((await t.owner.poll()).json().run).toMatchObject({ id: run.id, status: "running" });
    expect((await t.owner.send({ text: "다음" })).statusCode).toBe(409);
    expect(t.state(run)).toEqual(["streaming", "running", null]);
    await t.owner.stop(run.id);
    await t.idle();
    expect(t.state(run)).toEqual(["stopped", "interrupted", null]);
  });
});

describe("the end refused on and on", () => {
  type T = Awaited<ReturnType<typeof start>>;
  /** The owner's three ways out, each once storage works again. */
  const ways: Record<string, (t: T, runId: string) => Promise<unknown>> = {
    "the status poll": async (t) => expect((await t.owner.poll()).json().run).toBeNull(),
    "the stop": async (t, id) => expect((await t.owner.stop(id)).json()).toMatchObject({ status: "failed" }),
    "a new question": (t) => t.ask("다음"),
  };
  /** While it is refused: 200, 200, 409 — and nothing piles up. */
  async function refusing(t: T, run: Pick<Run, "id" | "assistantMessageId">, status: string) {
    const before = [t.state(run), t.events(run).length];
    for (let i = 0; i < 2; i++) {
      const poll = await t.owner.poll();
      expect([poll.statusCode, poll.json().run?.status]).toEqual([200, status]);
      const stop = await t.owner.stop(run.id);
      expect([stop.statusCode, stop.json().status]).toEqual([200, status]);
      expect((await t.owner.send({ text: "다음" })).statusCode).toBe(409);
    }
    expect([t.state(run), t.events(run).length]).toEqual(before);
    expect(t.runs.liveCount()).toBe(0);
  }

  for (const [way, go] of Object.entries(ways))
    for (const k of ["run", "parts"] satisfies EndWrite[])
      it(`${k}: the answer stays as it was, then ${way} ends it`, async () => {
        const t = await start();
        t.end.left.set(k, Infinity);
        const run = await t.ask();
        await t.idle();
        expect(t.state(run)).toEqual(["streaming", "running", null]);
        await refusing(t, run, "running");
        t.end.left.clear();
        await go(t, run.id);
        expect(t.state(run)).toEqual(FAILED);
        await t.idle();
      });

  for (const [way, go] of Object.entries(ways))
    it(`stopped before it started: pending and queued, then ${way} ends it`, async () => {
      const t = await start();
      t.end.left.set("run", Infinity);
      const run = t.begin();
      void t.runs.interrupt(run.id);
      await t.idle();
      expect(t.state(run)).toEqual(["pending", "queued", null]);
      await refusing(t, run, "queued");
      t.end.left.clear();
      await go(t, run.id);
      expect(t.state(run)).toEqual(FAILED);
      await t.idle();
    });

  it("no `part_update` for what the judgement adds — a file made by the run neither", async () => {
    const t = await start();
    t.end.left.set("run", Infinity);
    const run = await t.ask();
    await t.idle();
    const opts = (t.runs as unknown as { opts: { generatedFiles: () => object[] } }).opts;
    opts.generatedFiles = () => [{ id: "f1", name: "보고서.docx" }];
    await refusing(t, run, "running");
    expect(count(t.parts(run), "file_ref")).toBe(1);
    t.end.left.clear();
    await t.owner.poll();
    expect(t.state(run)).toEqual(FAILED);
    expect(t.events(run).some((e) => e.type === "part_update" && e.part.type === "file_ref")).toBe(false);
  });

  it("a question refused (400) leaves the earlier run over; its own key gives that run again", async () => {
    const t = await start();
    t.end.left.set("run", Infinity);
    const key = { "idempotency-key": "k-12345678" };
    const run = await t.ask("both", key);
    await t.idle();
    t.end.left.clear();
    const bad = await t.owner.send({ text: "x", fileIds: ["00000000-0000-4000-8000-000000000000"] });
    expect(bad.statusCode).toBe(400);
    expect(t.state(run)).toEqual(FAILED);
    const again = await t.owner.send({ text: "both" }, key);
    expect([again.statusCode, again.json().run]).toMatchObject([200, { id: run.id, status: "failed" }]);
  });

  it("nobody but the owner ends it: refused, or read as it is", async () => {
    const t = await start();
    t.end.left.set("run", Infinity);
    const run = await t.ask();
    await t.idle();
    shareWithShared(t.f, t.id);
    t.end.left.clear();
    const stored = () => JSON.stringify([t.state(run), t.parts(run), t.events(run)]);
    const before = stored();
    for (const who of ["admin", "stranger", "shared"] as const) {
      const u = t.as(who);
      const read = who === "shared" ? 200 : 403;
      const poll = await u.poll();
      expect([
        poll.statusCode,
        (await u.run(run.id)).statusCode,
        (await u.events(run.id)).statusCode,
      ]).toEqual([read, read, read]);
      if (who === "shared") expect(poll.json().run).toMatchObject({ id: run.id, status: "running" });
      expect([(await u.stop(run.id)).statusCode, (await u.send({ text: "x" })).statusCode]).toEqual([
        403, 403,
      ]);
    }
    expect(() => t.begin(t.f.users.stranger.id)).toThrow(RunBusyError); // whatever route let them in
    expect(stored()).toBe(before);
  });

  it("a server that is closing leaves it to the next start", async () => {
    const t = await start();
    t.end.left.set("run", Infinity);
    const run = await t.ask();
    await t.idle();
    t.end.left.clear();
    await t.runs.shutdown();
    await t.runs.interrupt(run.id);
    expect(t.state(run)).toEqual(["streaming", "running", null]);
    new RunManager(t.db, t.app.conversations!, new RuntimeRegistry(), t.app.appEvents).recover();
    expect(t.state(run)).toEqual(["error", "failed", "server_restart"]);
  });
});

describe("the write that starts the run refused", () => {
  for (const [table, status, left] of [
    ["runs", "running", ["pending", "queued", null]],
    ["messages", "streaming", ["pending", "running", null]],
  ] as const)
    it(`${table}: failed at once; its end refused too, at the owner's next poll`, async () => {
      const t = await start();
      t.db.$client.exec(
        `create temp trigger s before update of status on ${table} when new.status = '${status}' begin select raise(abort, 'x'); end`,
      );
      const once = await t.ask();
      await t.idle();
      expect(t.state(once)).toEqual(FAILED);
      t.end.left.set("run", Infinity);
      const run = await t.ask();
      await t.idle();
      expect(t.state(run)).toEqual(left);
      t.end.left.clear();
      expect((await t.owner.poll()).json().run).toBeNull();
      expect(t.state(run)).toEqual(FAILED);
    });
});

describe("the grace period's end: nothing escapes its timer", () => {
  const uncaught: unknown[] = [];
  const caught = (e: unknown) => uncaught.push(e);
  async function stopped(set: (t: Awaited<ReturnType<typeof start>>) => void) {
    uncaught.length = 0;
    process.on("uncaughtException", caught);
    closers.push(() => process.off("uncaughtException", caught));
    const t = await start({ adapter: stuck });
    const run = await t.ask("질문");
    await until(() => t.parts(run).length > 0);
    await t.owner.stop(run.id);
    set(t);
    await t.idle();
    expect(uncaught).toEqual([]);
    expect(types(t.parts(run))).toEqual(["text"]);
    return { t, run };
  }

  it("the write refused once: failed", async () => {
    const { t, run } = await stopped((x) => x.end.left.set("run", 1));
    expect(t.state(run)).toEqual(FAILED);
  });

  it("refused on and on: as it was", async () => {
    const { t, run } = await stopped((x) => x.end.left.set("run", Infinity));
    expect(t.state(run)).toEqual(["streaming", "running", null]);
  });

  it("the run cannot even be read", async () => {
    const box: { back?: () => void } = {};
    const { t, run } = await stopped((x) => {
      const m = x.runs as unknown as { get: unknown };
      m.get = () => {
        throw new Error("disk I/O error");
      };
      box.back = () => delete (m as { get?: unknown }).get;
    });
    box.back!();
    expect((await t.owner.poll()).json().run).toBeNull();
    expect(t.state(run)).toEqual(FAILED);
  });
});
