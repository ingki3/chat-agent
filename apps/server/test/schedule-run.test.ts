import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  Conversation,
  CSRF_HEADER,
  FILE_LIMITS,
  Schedule,
  ScheduleRun,
  type Message,
  type MessagePart,
  type Notification,
} from "@agentlee/shared";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";
import { inProcessDocRunner } from "../src/docgen/runner.js";
import { notifyResultSubscribers } from "../src/shares/notify.js";
import { SHARED_BODY } from "../src/notifications/compose.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, type Db } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import {
  defaultScript,
  FakeRuntime,
  releaseGate,
  type FakeScript,
  type FakeStep,
} from "../src/runtime/fake.js";
import type { ScheduleHandler, ScheduleRunContext } from "../src/schedules/engine.js";
import { RuntimeScheduleHandler } from "../src/schedules/handler.js";
import { clock } from "../src/notifications/compose.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily, type Family } from "./helpers/permission-matrix.js";
import { refuseEnd } from "./helpers/refuse-end.js";

/**
 * #56: a schedule run is a turn of the schedule's own result conversation, run by the RunManager on the FakeRuntime —
 * success, failure, retry then failure (and retry then success) leave the conversation, the run history and the
 * notification consistent (PRD FR-8.3·8.4·8.6); a crash at any step leaves exactly one message, one conversation run
 * per attempt, one result and one notification; the connection warning comes once per occurrence (FR-11.8).
 */
const closers: (() => unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

/** A folder of this test's own (#340: the data folder of the files its runs make), removed afterwards. */
function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-schedule-")));
  closers.push(async () => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const never = () => new Promise<never>(() => {});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await sleep(5);
  }
}

type Who = keyof Family["cookies"];
type Wrap = (inner: RuntimeScheduleHandler) => ScheduleHandler;

/** A FakeRuntime turn counter shared by the apps of one test (a "restarted" server is another app on the same DB). */
function scripted(turns: (n: number, text: string) => FakeStep[]) {
  let n = 0;
  const script: FakeScript = (input) => turns(++n, input.text);
  return { script, turns: () => n };
}

async function world(
  o: {
    db?: Db;
    script?: FakeScript;
    wrap?: Wrap;
    needsConnection?: boolean;
    runTools?: boolean;
    runTimeoutMs?: number;
    family?: boolean;
    /**
     * #340: runs that make documents — the real `doc_create` through our MCP server (the in-process document worker),
     * files in a data folder of this test's own; their text is not read (an extractor that answers at once).
     */
    docs?: boolean;
  } = {},
) {
  const db = o.db ?? createTestDb();
  const runtimes = new RuntimeRegistry();
  const runtime = new FakeRuntime({
    script: o.script ?? defaultScript,
    needsConnection: o.needsConnection ?? false,
    ...(o.runTools || o.docs ? { runTools: true } : {}),
  });
  runtimes.register(runtime);
  const box: { h?: ScheduleHandler } = {};
  const handler: ScheduleHandler = {
    execute: (c) => box.h!.execute(c),
    saveResult: (c, r) => box.h!.saveResult(c, r),
    notify: (c, r, s) => box.h!.notify(c, r, s),
  };
  const dir = o.docs ? tmp() : undefined;
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      ...(dir ? { DATA_DIR: path.join(dir, "data"), MASTER_KEY_PATH: path.join(dir, "master.key") } : {}),
    }),
    {
      db,
      logger: false,
      runtimes,
      runs: { flushMs: 0, interruptGraceMs: 50 },
      notifications: { sender: async () => {} },
      schedules: { handler, start: true, engine: { retryMs: 40, maxSleepMs: 20, stopGraceMs: 0 } },
      ...(o.docs
        ? {
            docs: { runner: inProcessDocRunner() },
            extract: { runner: async () => ({ ok: false as const, code: "extract_failed" }) },
          }
        : {}),
    },
  );
  closers.push(() => app.close());
  const inner = new RuntimeScheduleHandler({
    store: app.schedules!.store,
    conversations: app.conversations!,
    files: app.files!,
    runs: app.runs!,
    notifications: () => app.notifications,
    // As app.ts wires it (#52): the viewers of a shared result conversation who chose "알림 받기".
    sharedResult: (r) => notifyResultSubscribers(app.sharing!, app.notifications, r),
    runTimeoutMs: o.runTimeoutMs ?? 20_000,
  });
  box.h = o.wrap ? o.wrap(inner) : inner;
  await app.ready();
  const f = o.family === false ? undefined : await createFamily(app);
  return { app, db, f, inner, runtime, ...helpers(app, db, f) };
}

function helpers(app: FastifyInstance, db: Db, f: Family | undefined) {
  const req = (who: Who, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, body?: object) =>
    app.inject({
      method,
      url,
      headers: {
        host: "localhost:3000",
        cookie: f!.cookies[who],
        ...(method === "GET" ? {} : { origin: "http://localhost:3000", [CSRF_HEADER]: "1" }),
      },
      ...(method === "GET" ? {} : { payload: body ?? {} }),
    });
  const sql = db.$client;
  const runRow = (id: string) =>
    sql.prepare(`select * from schedule_runs where id = ?`).get(id) as {
      status: string;
      attempts: number;
      error_code: string | null;
      output_ref: string | null;
      result_ref: string | null;
      notified_at: number | null;
    };
  const finished = (id: string) => ["succeeded", "failed"].includes(runRow(id)?.status);
  const notes = (userId: string) =>
    sql
      .prepare(`select * from notifications where user_id = ? and kind like 'schedule_%' order by created_at`)
      .all(userId) as { kind: string; title: string; body: string; url: string; dedupe_key: string }[];
  const messagesOf = (conversationId: string, all = false) =>
    sql
      .prepare(`select * from messages where conversation_id = ? ${all ? "" : "and active = 1"} order by seq`)
      .all(conversationId)
      .map((m) => {
        const r = m as { id: string; role: string; status: string; parts: string; active: number };
        return { ...r, parts: JSON.parse(r.parts) as MessagePart[] };
      });
  const chatRuns = (conversationId: string) =>
    sql.prepare(`select * from runs where conversation_id = ? order by created_at`).all(conversationId) as {
      id: string;
      status: string;
      error_code: string | null;
    }[];
  const text = (parts: MessagePart[]) => parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
  return { req, sql, runRow, finished, notes, messagesOf, chatRuns, text };
}

const create = {
  name: "아침 브리핑",
  prompt: "관심 종목 정리해줘",
  timing: { type: "daily", time: "08:00" },
};

/** Makes a schedule of the owner and presses "바로 실행"; returns both. */
async function runNow(t: Awaited<ReturnType<typeof world>>, body: object = create) {
  const made = await t.req("owner", "POST", "/api/schedules", body);
  expect(made.statusCode).toBe(201);
  const s = Schedule.parse(made.json());
  const r = await t.req("owner", "POST", `/api/schedules/${s.id}/run`);
  expect(r.statusCode).toBe(201);
  return { s, run: ScheduleRun.parse(r.json().run) };
}

const reply = (...lines: string[]): FakeStep[] => [
  { text: lines.join("\n") },
  { usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.01 } },
];
const fail: FakeStep[] = [{ usage: { inputTokens: 3, outputTokens: 0 } }, { fail: "boom" }];

// ---- #340: runs that make documents in a result conversation with few places left ----

/** `doc_create` of one small report — a real call through our MCP server with the run's token. */
const makeDoc: FakeStep = {
  call: "doc_create",
  input: { kind: "docx", title: "주간 보고", blocks: [{ type: "paragraph", text: "이번 주 요약" }] },
};
type World = Awaited<ReturnType<typeof world>>;
/** Presses "바로 실행" and waits until the run is saved and its notification sent; the run's row. */
const runSaved = async (t: World, scheduleId: string) => {
  const r = await t.req("owner", "POST", `/api/schedules/${scheduleId}/run`);
  expect(r.statusCode, r.body).toBe(201);
  const run = ScheduleRun.parse(r.json().run);
  await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null, 20_000);
  return t.runRow(run.id);
};
const conversationOf = async (t: World, scheduleId: string) =>
  Schedule.parse((await t.req("owner", "GET", `/api/schedules/${scheduleId}`)).json()).conversationId!;
const upload = async (t: World, conversationId: string, name: string, body: string) => {
  const r = await t.app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/files`,
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      [CSRF_HEADER]: "1",
      cookie: t.f!.cookies.owner,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    payload: Buffer.from(body),
  });
  expect(r.statusCode, r.body).toBe(201);
};
/** Every tool result of every message (active or not) of the conversation. */
const toolResults = (t: World, conversationId: string) =>
  t.messagesOf(conversationId, true).flatMap((m) => m.parts.filter((p) => p.type === "tool_result"));

describe("schedule runs in the result conversation (#56)", () => {
  it("success: a new message in the owner's schedule conversation, the history, '새 결과' and one notification", async () => {
    const t = await world({ script: () => reply("첫 줄 요약", "둘째 줄", "셋째 줄은 알림에 없음") });
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    const row = t.runRow(run.id);
    expect(row).toMatchObject({ status: "succeeded", attempts: 1, error_code: null });
    // The schedule now names its conversation: the owner's, kind schedule, titled with the schedule's name.
    const sched = Schedule.parse((await t.req("owner", "GET", `/api/schedules/${s.id}`)).json());
    const convId = sched.conversationId!;
    const conv = Conversation.parse((await t.req("owner", "GET", `/api/conversations/${convId}`)).json());
    expect(conv).toMatchObject({ kind: "schedule", title: "아침 브리핑", newResult: true });
    // The prompt as the user's message, the reply right after it — the run's result reference.
    const msgs = (await t.req("owner", "GET", `/api/conversations/${convId}/messages`)).json<{
      items: Message[];
    }>().items;
    expect(msgs.map((m) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "complete"],
    ]);
    expect(t.text(msgs[0]!.parts)).toBe("관심 종목 정리해줘");
    expect(row.result_ref).toBe(msgs[1]!.id);
    // The conversation run is the run's output; its usage counts for the owner as `schedule` (#44) and its cost
    // reaches the history (#55).
    const [chat] = t.chatRuns(convId);
    expect(row.output_ref).toBe(chat!.id);
    const usage = t.sql
      .prepare(`select user_id, purpose from usage_records where run_id = ?`)
      .all(chat!.id) as { user_id: string; purpose: string }[];
    expect(usage).toEqual([{ user_id: t.f!.users.owner.id, purpose: "schedule" }]);
    t.sql.prepare(`update usage_records set priced_cost_micros = 7000 where run_id = ?`).run(chat!.id);
    const hist = (await t.req("owner", "GET", `/api/schedules/${s.id}/runs`)).json().runs as unknown[];
    expect(ScheduleRun.parse(hist[0]).costUsd).toBeCloseTo(0.007, 8);
    // One notification: title = the name, body = the first two lines, link = the result message (FR-8.4).
    const [n, ...more] = t.notes(t.f!.users.owner.id);
    expect(more).toEqual([]);
    expect(n).toMatchObject({
      kind: "schedule_succeeded",
      title: "아침 브리핑",
      body: "첫 줄 요약\n둘째 줄…",
      url: `/c/${convId}#m-${msgs[1]!.id}`,
    });
    const inbox = (await t.req("owner", "GET", "/api/notifications")).json<{ items: Notification[] }>().items;
    expect(inbox.map((x) => x.kind)).toContain("schedule_succeeded");
    // The sidebar's "새 결과" until the owner opens it; only the owner may clear it, the admin sees nothing.
    expect((await t.req("admin", "GET", `/api/conversations/${convId}`)).statusCode).toBe(403);
    expect((await t.req("admin", "POST", `/api/conversations/${convId}/result-seen`)).statusCode).toBe(403);
    const list = (await t.req("owner", "GET", "/api/conversations")).json<{ items: Conversation[] }>().items;
    expect(list.find((c) => c.id === convId)?.newResult).toBe(true);
    expect(conv.newResultMessageId).toBe(msgs[1]!.id);
    // Seen for another (older) message: a newer result stays marked.
    const stale = await t.req("owner", "POST", `/api/conversations/${convId}/result-seen`, {
      messageId: msgs[0]!.id,
    });
    expect(Conversation.parse(stale.json()).newResult).toBe(true);
    const bad = await t.req("owner", "POST", `/api/conversations/${convId}/result-seen`, { messageId: 1 });
    expect(bad.statusCode).toBe(400);
    const seen = await t.req("owner", "POST", `/api/conversations/${convId}/result-seen`, {
      messageId: msgs[1]!.id,
    });
    expect(Conversation.parse(seen.json())).toMatchObject({ newResult: false, newResultMessageId: null });
  });

  it("a viewer of the shared result conversation who chose it is told too, with the shared body (#52, FR-8.8)", async () => {
    const t = await world({ script: () => reply("오늘의 결과 비밀 요약", "둘째 줄") });
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    const convId = Schedule.parse(
      (await t.req("owner", "GET", `/api/schedules/${s.id}`)).json(),
    ).conversationId!;
    const share = await t.req("owner", "POST", `/api/conversations/${convId}/shares`, {
      target: { audience: "users", userIds: [t.f!.users.shared.id, t.f!.users.stranger.id] },
      mode: "live",
    });
    expect(share.statusCode).toBe(201);
    const shareId = share.json<{ id: string }>().id;
    const sub = await t.app.inject({
      method: "PUT",
      url: `/api/shares/${shareId}/subscription`,
      headers: {
        host: "localhost:3000",
        cookie: t.f!.cookies.shared,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
      },
      payload: { notifyResults: true },
    });
    expect(sub.statusCode).toBe(200);
    // The owner renames the schedule: its name is the owner's (the viewer cannot read the schedule) — it must not
    // reach the viewer's notification (review #119 P1).
    const secretName = "엄마만 아는 새 이름";
    expect((await t.req("owner", "PATCH", `/api/schedules/${s.id}`, { name: secretName })).statusCode).toBe(
      200,
    );
    expect((await t.req("shared", "GET", `/api/schedules/${s.id}`)).statusCode).not.toBe(200);
    const again = await t.req("owner", "POST", `/api/schedules/${s.id}/run`);
    const run2 = ScheduleRun.parse(again.json().run);
    await until(() => t.finished(run2.id) && t.runRow(run2.id).notified_at !== null);
    const theirs = t.notes(t.f!.users.shared.id);
    expect(theirs).toHaveLength(1);
    expect(theirs[0]).toMatchObject({ kind: "schedule_succeeded", url: `/shared/${shareId}` });
    expect(theirs[0]!.body).not.toContain("비밀 요약");
    // Every field from the share as the viewer sees it: the shared title, the fixed shared body, the share's link.
    const view = (await t.req("shared", "GET", `/api/shares/${shareId}/view`)).json<{
      share: { title: string };
    }>();
    expect(theirs[0]!.title).toBe(view.share.title);
    expect(theirs[0]!.body).toBe(SHARED_BODY);
    const api = (await t.req("shared", "GET", "/api/notifications")).body;
    expect(api).not.toContain(secretName);
    expect(JSON.stringify(theirs)).not.toContain(secretName);
    expect(JSON.stringify(theirs)).not.toContain(convId);
    // The owner's own notification does use the new name.
    expect(t.notes(t.f!.users.owner.id).at(-1)!.title).toBe(secretName);
    // Shared with them too, but not chosen: nothing.
    expect(t.notes(t.f!.users.stranger.id)).toEqual([]);
    // The owner still gets theirs, one per run.
    expect(t.notes(t.f!.users.owner.id)).toHaveLength(2);
  });

  it("each run is a new message of the same conversation; the finance check applies to the result (#30)", async () => {
    const t = await world({ script: defaultScript });
    const { s, run } = await runNow(t, { ...create, prompt: "/finance" });
    await until(() => t.finished(run.id));
    const second = ScheduleRun.parse((await t.req("owner", "POST", `/api/schedules/${s.id}/run`)).json().run);
    await until(() => t.finished(second.id));
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    const msgs = t.messagesOf(convId);
    expect(msgs.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    for (const m of msgs.filter((x) => x.role === "assistant"))
      expect(m.parts.some((p) => p.type === "finance_note")).toBe(true);
    expect(t.notes(t.f!.users.owner.id)).toHaveLength(2);
  });

  it("retry then failure: one message, its reply retried in place, a failure message with the reason, one failure notification", async () => {
    const t = await world({ script: () => fail });
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(t.runRow(run.id)).toMatchObject({ status: "failed", attempts: 2, error_code: "run_failed" });
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    // One user message: the retry regenerated the failed reply (kept as an earlier version), then the failure.
    const active = t.messagesOf(convId);
    expect(active.map((m) => [m.role, m.status])).toEqual([
      ["user", "complete"],
      ["assistant", "error"],
      ["assistant", "complete"],
    ]);
    expect(t.text(active[2]!.parts)).toBe(
      "**예약 실행 실패** — 응답 중 오류가 났어요.\n\n2분 뒤 한 번 더 시도했지만 실패했어요.",
    );
    expect(t.messagesOf(convId, true).filter((m) => m.role === "user")).toHaveLength(1);
    expect(t.chatRuns(convId).map((r) => [r.status, r.error_code])).toEqual([
      ["failed", "runtime_error"],
      ["failed", "runtime_error"],
    ]);
    expect(t.runRow(run.id).result_ref).toBe(active[2]!.id);
    const attempts = t.app.schedules!.store.attempts(run.id);
    expect(attempts.map((a) => a.attempt)).toEqual([1, 2]);
    // Both attempts' usage is the run's (and the owner's).
    t.sql.prepare(`update usage_records set priced_cost_micros = 1000 where conversation_id = ?`).run(convId);
    const hist = (await t.req("owner", "GET", `/api/schedules/${s.id}/runs`)).json().runs as unknown[];
    expect(ScheduleRun.parse(hist[0]).costUsd).toBeCloseTo(0.002, 8);
    const ns = t.notes(t.f!.users.owner.id);
    expect(ns).toEqual([
      expect.objectContaining({
        kind: "schedule_failed",
        title: "아침 브리핑",
        body: "실행 실패 — 응답 중 오류가 났어요",
        url: `/c/${convId}#m-${active[2]!.id}`,
      }),
    ]);
    expect(
      Conversation.parse((await t.req("owner", "GET", `/api/conversations/${convId}`)).json()).newResult,
    ).toBe(true);
  });

  it("failure then a successful retry: the retry's reply is the result, one success notification", async () => {
    const t = await world({
      script: (() => {
        let n = 0;
        return () => (++n === 1 ? fail : reply("두 번째에 됐어요"));
      })(),
    });
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(t.runRow(run.id)).toMatchObject({ status: "succeeded", attempts: 2 });
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    const active = t.messagesOf(convId);
    expect(active.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(t.text(active[1]!.parts)).toBe("두 번째에 됐어요");
    expect(t.runRow(run.id).result_ref).toBe(active[1]!.id);
    expect(t.notes(t.f!.users.owner.id).map((n) => [n.kind, n.body])).toEqual([
      ["schedule_succeeded", "두 번째에 됐어요"],
    ]);
  });

  /** A schedule whose first attempt fails; `box.between` runs before the second one. Every answer is "답 n". */
  async function twoAttempts(slow?: number) {
    let n = 0;
    const box: { between?: (conversationId: string) => Promise<void> } = {};
    const t = await world({
      script: () =>
        ++n === 1 ? fail : n === slow ? [{ delayMs: 300 }, ...reply(`답 ${n}`)] : reply(`답 ${n}`),
      wrap: (h) => ({
        saveResult: (c, r) => h.saveResult(c, r),
        notify: (c, r, s) => h.notify(c, r, s),
        execute: async (c) => {
          if (c.attempt === 2)
            await box.between!(t.app.schedules!.store.byId(c.scheduleId)!.conversation_id!);
          return h.execute(c);
        },
      }),
    });
    const change = async (id: string, messageId: string, lastSeq: number) => {
      const url = `/api/conversations/${id}/messages/${messageId}/edit`;
      const r = await t.req("owner", "POST", url, { text: "고친 말", lastSeq });
      return [r.statusCode, r.json<{ error?: string }>().error];
    };
    const ended = (id: string) =>
      until(() => t.chatRuns(id).every((r) => ["done", "failed"].includes(r.status)));
    const said = (id: string) => t.messagesOf(id).map((m) => [m.role, m.status, t.text(m.parts)]);
    return { ...t, box, change, ended, said };
  }

  it("#600: the owner writes there between the two attempts: the retry is a new message, nothing is cut", async () => {
    const t = await twoAttempts();
    t.box.between = async (id) => {
      const sent = await t.req("owner", "POST", `/api/conversations/${id}/messages`, {
        text: "그사이 쓴 말",
      });
      expect(sent.statusCode).toBe(201);
      await t.ended(id);
    };
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(t.runRow(run.id)).toMatchObject({ status: "succeeded", attempts: 2, error_code: null });
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    const active = t.messagesOf(convId);
    expect(active.map((m) => [m.role, m.status, t.text(m.parts)])).toEqual([
      ["user", "complete", create.prompt],
      ["assistant", "error", ""],
      ["user", "complete", "그사이 쓴 말"],
      ["assistant", "complete", "답 2"],
      ["user", "complete", create.prompt],
      ["assistant", "complete", "답 3"],
    ]);
    expect(t.messagesOf(convId, true)).toHaveLength(active.length);
    expect(t.runRow(run.id).result_ref).toBe(active.at(-1)!.id);
  });

  it("#606: the retry has made the answer again: an edit of a screen that shows the failed one is refused", async () => {
    const t = await twoAttempts();
    let shown = 0;
    t.box.between = async (id) => void (shown = t.app.conversations!.messages(id, { limit: 9 }).at(-1)!.seq);
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    const id = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    const [asked, result] = t.app.conversations!.messages(id, { limit: 9 });
    const before = t.messagesOf(id, true);
    expect(t.said(id)[1]).toEqual(["assistant", "complete", "답 2"]);
    expect(await t.change(id, asked!.id, shown)).toEqual([409, "unseen_message"]);
    expect(t.messagesOf(id, true)).toEqual(before);
    expect(await t.change(id, asked!.id, result!.seq)).toEqual([200, undefined]);
    await t.ended(id);
  });

  it.each([
    ["answered: the retry is a new message after it", false],
    ["still being answered: the retry ends as `run_failed`", true],
  ])("#606: the failed attempt's message changed before the retry, %s", async (_, going) => {
    const t = await twoAttempts(going ? 2 : undefined);
    t.box.between = async (id) => {
      const [asked, failed] = t.app.conversations!.messages(id, { limit: 9 });
      expect(await t.change(id, asked!.id, failed!.seq)).toEqual([200, undefined]);
      if (!going) await t.ended(id);
    };
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    const id = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    await t.ended(id);
    expect(t.runRow(run.id)).toMatchObject(
      going
        ? { status: "failed", attempts: 2, error_code: "run_failed" }
        : { status: "succeeded", attempts: 2, error_code: null },
    );
    expect(t.said(id)).toEqual([
      ["user", "complete", "고친 말"],
      ["assistant", "complete", "답 2"],
      ...(going
        ? [["assistant", "complete", expect.stringContaining("다른 응답이 진행 중이었어요")]]
        : [
            ["user", "complete", create.prompt],
            ["assistant", "complete", "답 3"],
          ]),
    ]);
  });

  for (const n of [1, 2])
    it(`#280: the conversation run's end refused ${n === 1 ? "once: the retry's reply is the result" : "at both attempts: run_failed"}`, async () => {
      const box: { end?: ReturnType<typeof refuseEnd> } = {};
      let turns = 0;
      const t = await world({
        script: () => {
          if (++turns <= n) box.end!.left.set("run", 1); // this attempt's end, once
          return reply("요약");
        },
      });
      const end = (box.end = refuseEnd(t.app, t.db));
      const { s, run } = await runNow(t);
      await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
      expect(end.refused).toHaveLength(n);
      expect(t.runRow(run.id)).toMatchObject({
        attempts: 2,
        ...(n === 1
          ? { status: "succeeded", error_code: null }
          : { status: "failed", error_code: "run_failed" }),
      });
      const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
      expect(t.chatRuns(convId).map((r) => [r.status, r.error_code])).toEqual([
        ["failed", "runtime_error"],
        n === 1 ? ["done", null] : ["failed", "runtime_error"],
      ]);
      expect(t.notes(t.f!.users.owner.id)).toHaveLength(1);
    });

  it("runs with the owner's permissions only: a model taken away fails `not_allowed`, nothing is run", async () => {
    const t = await world({ script: () => reply("x") });
    const made = Schedule.parse((await t.req("owner", "POST", "/api/schedules", create)).json());
    t.app.connections!.store.setPolicy(t.f!.users.owner.id, {
      runtime: "claude-code",
      allowed: true,
      models: ["fake-small"],
      efforts: "all",
      allowPersonal: true,
      allowShared: true,
    });
    const run = ScheduleRun.parse((await t.req("owner", "POST", `/api/schedules/${made.id}/run`)).json().run);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(t.runRow(run.id)).toMatchObject({ status: "failed", attempts: 2, error_code: "not_allowed" });
    const convId = t.app.schedules!.store.byId(made.id)!.conversation_id!;
    expect(t.chatRuns(convId)).toEqual([]);
    const msgs = t.messagesOf(convId);
    expect(msgs).toHaveLength(1);
    expect(t.text(msgs[0]!.parts)).toContain("예약의 런타임·모델을 지금은 쓸 수 없어요");
    expect(t.notes(t.f!.users.owner.id).map((n) => n.kind)).toEqual(["schedule_failed"]);
  });

  it("visual blocks: a scheduled run and a youth account have their instructions, and its answer keeps the block as written (#412 C9)", async () => {
    const block =
      '```chart\n{"type":"waterfall","labels":["10월","식비"],"series":[{"name":"생활비","values":[234,26]}]}\n```';
    const t = await world({ script: () => reply(block) });
    t.app.users!.setYouth(t.f!.users.owner.id, true);
    const { s, run } = await runNow(t);
    await until(() => t.finished(run.id));
    expect(t.runRow(run.id).status).toBe("succeeded");
    expect(t.runtime.systemPrompts).toHaveLength(1);
    expect(t.runtime.systemPrompts[0]).toContain("\n## 시각 요소\n");
    // The diagrams' too (#608): the same common instructions.
    expect(t.runtime.systemPrompts[0]).toContain("\n## 다이어그램\n");
    expect(t.runtime.systemPrompts[0]).toContain("`waterfall`(폭포");
    expect(t.text(t.messagesOf(await conversationOf(t, s.id)).at(-1)!.parts)).toBe(block);
  });

  it("a stored conversation that is not the owner's schedule conversation is never written to", async () => {
    const t = await world({ script: () => reply("ok") });
    const made = Schedule.parse((await t.req("owner", "POST", "/api/schedules", create)).json());
    const theirs = t.app.conversations!.create(t.f!.users.stranger.id, { kind: "schedule" });
    const mine = t.app.conversations!.create(t.f!.users.owner.id, {});
    for (const wrong of [theirs.id, mine.id]) {
      t.app.schedules!.store.setConversation(made.id, wrong);
      const run = ScheduleRun.parse(
        (await t.req("owner", "POST", `/api/schedules/${made.id}/run`)).json().run,
      );
      await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
      expect(t.messagesOf(wrong)).toEqual([]);
      const used = t.app.schedules!.store.byId(made.id)!.conversation_id!;
      expect(used).not.toBe(wrong);
      expect(t.app.conversations!.get(used)).toMatchObject({
        ownerId: t.f!.users.owner.id,
        kind: "schedule",
      });
    }
  });

  it("a conversation run that does not end in time is stopped: `timeout`", async () => {
    const t = await world({ script: () => [{ delayMs: 5000 }, { text: "늦음" }], runTimeoutMs: 60 });
    const { run } = await runNow(t);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(t.runRow(run.id)).toMatchObject({ status: "failed", error_code: "timeout", attempts: 2 });
    expect(t.notes(t.f!.users.owner.id)[0]!.body).toBe("실행 실패 — 제한 시간 안에 끝나지 않았어요");
  });

  for (const n of [1, 2])
    it(`#280: stopped at the time limit, the end refused at attempt ${n}: run_failed for that attempt only`, async () => {
      const box: { end?: ReturnType<typeof refuseEnd> } = {};
      let turns = 0;
      const t = await world({
        script: () => {
          if (++turns === n) box.end!.left.set("run", 1);
          return [{ delayMs: 5000 }, { text: "늦음" }];
        },
        runTimeoutMs: 60,
      });
      const end = (box.end = refuseEnd(t.app, t.db));
      const { s, run } = await runNow(t);
      await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
      expect(end.refused).toEqual(["run"]);
      const last = n === 2;
      expect(t.runRow(run.id)).toMatchObject({
        status: "failed",
        error_code: last ? "run_failed" : "timeout",
        attempts: 2,
      });
      const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
      const refused = ["failed", "runtime_error"];
      const stopped = ["interrupted", null];
      expect(t.chatRuns(convId).map((r) => [r.status, r.error_code])).toEqual(
        last ? [stopped, refused] : [refused, stopped],
      );
      expect(t.notes(t.f!.users.owner.id).map((x) => x.body)).toEqual([
        `실행 실패 — ${last ? "응답 중 오류가 났어요" : "제한 시간 안에 끝나지 않았어요"}`,
      ]);
    });

  it("#280: no connection, that end refused at the first attempt: one retry, its own reason", async () => {
    const t = await world({ needsConnection: true });
    const end = refuseEnd(t.app, t.db);
    end.left.set("run", 1);
    // Straight into the store: the API makes no schedule without a connection (it was lost since).
    const store = t.app.schedules!.store;
    const s = store.create(
      t.f!.users.owner.id,
      {
        ...create,
        timing: { type: "daily", time: "09:00" },
        timeZone: "Asia/Seoul",
        skills: [],
        notify: true,
        settings: { runtime: "claude-code", model: "fake-large", effort: "medium", useShared: false },
      },
      Date.now(),
    );
    const run = store.manual(s.id, Date.now())!;
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(end.refused).toEqual(["run"]);
    expect(t.runRow(run.id)).toMatchObject({
      status: "failed",
      error_code: "runtime_unavailable",
      attempts: 2,
    });
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    expect(t.chatRuns(convId).map((r) => [r.status, r.error_code])).toEqual([
      ["failed", "runtime_error"],
      ["failed", "no_connection"],
    ]);
    expect(t.notes(t.f!.users.owner.id)).toHaveLength(1);
  });

  it("the same attempt asked twice begins one conversation run with one message (idempotent per attempt)", async () => {
    const t = await world({ script: () => [{ delayMs: 50 }, ...reply("한 번")] });
    const made = Schedule.parse((await t.req("owner", "POST", "/api/schedules", create)).json());
    // Claimed at once (as the engine would), so the running engine leaves it to this test.
    const row = t.app.schedules!.store.manual(made.id, Date.now())!;
    expect(t.app.schedules!.store.claim(row.id, Date.now())).toBe(true);
    const ctx: ScheduleRunContext = {
      runId: row.id,
      runKey: row.run_key,
      scheduleId: made.id,
      ownerId: t.f!.users.owner.id,
      schedule: made,
      scheduledAt: row.scheduled_at,
      trigger: "manual",
      attempt: 1,
      signal: new AbortController().signal,
    };
    const [a, b] = await Promise.all([t.inner.execute(ctx), t.inner.execute(ctx)]);
    expect(a).toEqual(b);
    expect(a.ok).toBe(true);
    const convId = t.app.schedules!.store.byId(made.id)!.conversation_id!;
    expect(t.chatRuns(convId)).toHaveLength(1);
    expect(t.messagesOf(convId, true).map((m) => m.role)).toEqual(["user", "assistant"]);
    // And saving / notifying again stores nothing twice.
    const out = { status: "succeeded" as const, code: null, outputRef: a.outputRef ?? null };
    const s1 = await t.inner.saveResult(ctx, out);
    const s2 = await t.inner.saveResult(ctx, out);
    expect(s1).toEqual(s2);
    await t.inner.notify(ctx, out, s1);
    await t.inner.notify(ctx, out, s2);
    expect(t.notes(t.f!.users.owner.id)).toHaveLength(1);
  });

  it("#340 · the same attempt asked again after its first call took the conversation's last place: the same run, no new conversation", async () => {
    const turns = scripted((n) => (n === 1 ? reply("첫 결과") : [makeDoc, ...reply("보고서를 만들었어요")]));
    const t = await world({ docs: true, script: turns.script });
    const made = Schedule.parse((await t.req("owner", "POST", "/api/schedules", create)).json());
    // A first run makes the result conversation; the owner's uploads leave it one free place.
    expect((await runSaved(t, made.id)).status).toBe("succeeded");
    const convId = await conversationOf(t, made.id);
    for (let i = 1; i < FILE_LIMITS.perConversation; i++)
      await upload(t, convId, `메모${i}.txt`, `메모 ${i}\n`);
    expect(t.app.files!.placesTaken(convId)).toBe(FILE_LIMITS.perConversation - 1);
    // The attempt, claimed at once (as the engine would), so the running engine leaves it to this test.
    const row = t.app.schedules!.store.manual(made.id, Date.now())!;
    expect(t.app.schedules!.store.claim(row.id, Date.now())).toBe(true);
    const ctx: ScheduleRunContext = {
      runId: row.id,
      runKey: row.run_key,
      scheduleId: made.id,
      ownerId: t.f!.users.owner.id,
      schedule: made,
      scheduledAt: row.scheduled_at,
      trigger: "manual",
      attempt: 1,
      signal: new AbortController().signal,
    };
    const a = await t.inner.execute(ctx);
    expect(a.ok).toBe(true);
    // Its document took the last place.
    expect(t.app.files!.placesTaken(convId)).toBe(FILE_LIMITS.perConversation);
    const conversations = () =>
      (t.sql.prepare("SELECT count(*) AS n FROM conversations").get() as { n: number }).n;
    const before = conversations();
    // Asked again: the attempt keeps its conversation — the same run, no empty new conversation, no run_failed.
    const b = await t.inner.execute(ctx);
    expect(b).toEqual(a);
    expect(conversations()).toBe(before);
    expect(t.app.schedules!.store.byId(made.id)!.conversation_id).toBe(convId);
    expect(t.chatRuns(convId)).toHaveLength(2);
    // The next attempt (a new one) decides afresh: the full conversation is left for a new one.
    const next = { ...ctx, attempt: 2 };
    expect((await t.inner.execute(next)).ok).toBe(true);
    const moved = t.app.schedules!.store.byId(made.id)!.conversation_id!;
    expect(moved).not.toBe(convId);
    expect(t.messagesOf(moved).map((m) => m.role)).toEqual(["user", "assistant"]);
  }, 60_000);
});

describe("crash at any step (#56 on the #33 contract)", () => {
  it("the server dies mid-run: the next start retries once — one message, one turn per attempt, one notification", async () => {
    const db = createTestDb();
    const turns = scripted((n) =>
      n === 1 ? [{ delayMs: 10_000 }, { text: "못 끝냄" }] : reply("다시 해서 됐어요"),
    );
    const a = await world({ db, script: turns.script });
    const { s, run } = await runNow(a);
    await until(() => turns.turns() === 1 && a.runRow(run.id).status === "running");
    await sleep(20);
    await a.app.close();
    closers.splice(closers.indexOf(closers.at(-1)!), 1);
    expect(a.runRow(run.id)).toMatchObject({ status: "running", attempts: 1 });

    const b = await world({ db, script: turns.script, family: false });
    await until(() => b.finished(run.id) && b.runRow(run.id).notified_at !== null);
    expect(b.runRow(run.id)).toMatchObject({ status: "succeeded", attempts: 2 });
    const convId = b.app.schedules!.store.byId(s.id)!.conversation_id!;
    // Two attempts, two turns — the first one ended by the restart, never resumed or run again.
    expect(turns.turns()).toBe(2);
    expect(b.chatRuns(convId).map((r) => [r.status, r.error_code])).toEqual([
      ["failed", "server_restart"],
      ["done", null],
    ]);
    expect(b.messagesOf(convId, true).filter((m) => m.role === "user")).toHaveLength(1);
    expect(b.messagesOf(convId).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(b.notes(a.f!.users.owner.id).map((n) => n.kind)).toEqual(["schedule_succeeded"]);
  });

  const hangs: [string, (hit: () => void) => Wrap][] = [
    ["before the result is saved", (hit) => (h) => ({ ...bind(h), saveResult: () => (hit(), never()) })],
    [
      "after the result was saved, before it was recorded",
      (hit) => (h) => ({
        ...bind(h),
        saveResult: async (c, o) => (await h.saveResult(c, o), hit(), never()),
      }),
    ],
    ["before the notification", (hit) => (h) => ({ ...bind(h), notify: () => (hit(), never()) })],
    [
      "after the notification was published, before it was recorded",
      (hit) => (h) => ({ ...bind(h), notify: async (c, o, s) => (await h.notify(c, o, s), hit(), never()) }),
    ],
  ];
  it.each(hangs)("dies %s: one failure message, one result, one notification", async (_, hang) => {
    const db = createTestDb();
    let reached = false;
    const a = await world({ db, script: () => fail, wrap: hang(() => (reached = true)) });
    const { s, run } = await runNow(a);
    await until(() => reached);
    await a.app.close();
    closers.splice(closers.indexOf(closers.at(-1)!), 1);
    const b = await world({ db, script: () => fail, family: false });
    await until(() => b.finished(run.id));
    const convId = b.app.schedules!.store.byId(s.id)!.conversation_id!;
    const failures = b
      .messagesOf(convId, true)
      .filter((m) => b.text(m.parts).startsWith("**예약 실행 실패**"));
    expect(failures).toHaveLength(1);
    expect(b.runRow(run.id)).toMatchObject({ status: "failed", result_ref: failures[0]!.id });
    expect(
      b.sql.prepare(`select count(*) as n from schedule_results where schedule_run_id = ?`).get(run.id),
    ).toEqual({
      n: 1,
    });
    expect(b.notes(a.f!.users.owner.id).map((n) => n.kind)).toEqual(["schedule_failed"]);
    expect(b.chatRuns(convId)).toHaveLength(2);
  });
});

const bind = (h: RuntimeScheduleHandler): ScheduleHandler => ({
  execute: (c) => h.execute(c),
  saveResult: (c, o) => h.saveResult(c, o),
  notify: (c, o, s) => h.notify(c, o, s),
});

describe("connection warning before the next run (FR-11.8)", () => {
  it("a schedule whose connection is gone is warned about once per occurrence, an hour ahead", async () => {
    // A runtime that needs a connection, and the owner has none: the run would fail `no_connection`.
    const t = await world({ needsConnection: true });
    const owner = t.f!.users.owner.id;
    const at = Date.UTC(2026, 10, 13, 0, 0); // 09:00 in Seoul
    const s = t.app.schedules!.store.create(
      owner,
      {
        name: "주간 정리",
        prompt: "x",
        timing: { type: "daily", time: "09:00" },
        timeZone: "Asia/Seoul",
        skills: [],
        notify: true,
        settings: { runtime: "claude-code", model: "fake-large", effort: "medium", useShared: false },
      },
      at - 3 * 3600_000,
    );
    expect(s.next_run_at).toBe(at);
    const w = t.app.schedules!.warnings!;
    // More than an hour ahead: nothing yet.
    expect(w.check(at - 2 * 3600_000)).toBe(0);
    expect(t.notes(owner)).toEqual([]);
    // Within the hour: one warning, however often it is checked (and after a restart — the key is stored).
    w.check(at - 50 * 60_000);
    w.check(at - 10 * 60_000);
    w.check(at - 10 * 60_000);
    const [n, ...rest] = t.notes(owner);
    expect(rest).toEqual([]);
    expect(n).toMatchObject({
      kind: "schedule_warning",
      title: "주간 정리",
      url: `/schedules/${s.id}`,
      dedupe_key: `schedule-warning:${s.id}@${at}`,
    });
    expect(n!.body).toContain("오전 9:00 실행 전에 확인해 주세요 — Claude Code 연결을 쓸 수 없어요.");
    // The next occurrence is warned about again (once).
    const next = at + 24 * 3600_000;
    t.sql.prepare(`update schedules set next_run_at = ? where id = ?`).run(next, s.id);
    w.check(next - 30 * 60_000);
    w.check(next - 20 * 60_000);
    expect(t.notes(owner)).toHaveLength(2);
    // Paused: none.
    t.sql
      .prepare(`update schedules set paused = 1, next_run_at = ? where id = ?`)
      .run(next + 86_400_000, s.id);
    w.check(next + 86_400_000 - 600_000);
    expect(t.notes(owner)).toHaveLength(2);
    // The owner only: the admin's inbox has none of it.
    expect(t.notes(t.f!.users.admin.id)).toEqual([]);
  });

  it("a usable schedule gets no warning", async () => {
    const t = await world();
    const s = Schedule.parse((await t.req("owner", "POST", "/api/schedules", create)).json());
    expect(t.app.schedules!.warnings!.check(s.nextRunAt! - 600_000)).toBe(0);
    expect(t.notes(t.f!.users.owner.id)).toEqual([]);
    // Taken away by the admin: now it is warned about.
    t.app.connections!.store.setPolicy(t.f!.users.owner.id, {
      runtime: "claude-code",
      allowed: false,
      models: "all",
      efforts: "all",
      allowPersonal: true,
      allowShared: true,
    });
    expect(t.app.schedules!.warnings!.check(s.nextRunAt! - 600_000)).toBe(1);
    expect(t.notes(t.f!.users.owner.id).map((n) => n.kind)).toEqual(["schedule_warning"]);
  });
});

describe("the warning's time (locale-independent, review #116)", () => {
  it("reads 오전/오후 h:mm in the schedule's zone whatever the server locale", () => {
    expect(clock(Date.UTC(2026, 10, 13, 0, 0), "Asia/Seoul")).toBe("오전 9:00");
    expect(clock(Date.UTC(2026, 10, 13, 3, 5), "Asia/Seoul")).toBe("오후 12:05");
    expect(clock(Date.UTC(2026, 10, 13, 15, 0), "Asia/Seoul")).toBe("오전 12:00");
    expect(clock(Date.UTC(2026, 10, 13, 13, 30), "America/New_York")).toBe("오전 8:30");
    expect(clock(Date.UTC(2026, 10, 13, 0, 0), "Mars/Base")).toBe("오전 9:00");
  });
});

describe("known secrets (#78)", () => {
  it("the result, the failure reason and the notification carry no known secret — also one registered after storing", async () => {
    const early = `sk-early-${crypto.randomBytes(12).toString("base64url")}`;
    const late = `late-${crypto.randomBytes(12).toString("base64url")}`;
    knownSecrets.add(early);
    const t = await world({
      script: () => reply(`키 ${early} 그리고 ${late}`, "둘째"),
      // A secret registered after the reply was stored, before the notification.
      wrap: (h) => ({
        ...bind(h),
        notify: async (c, o, s) => {
          knownSecrets.add(late);
          return h.notify(c, o, s);
        },
      }),
    });
    const { s, run } = await runNow(t, { ...create, name: "브리핑" });
    await until(() => t.finished(run.id));
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    expect(JSON.stringify(t.messagesOf(convId))).not.toContain(early);
    const all = JSON.stringify(t.notes(t.f!.users.owner.id));
    expect(all).not.toContain(early);
    expect(all).not.toContain(late);
    expect(t.notes(t.f!.users.owner.id)).toHaveLength(1);
  });
});

const CLAUDE_KEY = `sk-ant-SCHEDRUNFAKE${"c".repeat(24)}`;

describe("the schedule's own settings, never more (review #116)", () => {
  it("useShared is the schedule's: set back to personal, the run uses the personal connection; the warning agrees", async () => {
    const t = await world({ needsConnection: true, script: () => reply("ok") });
    const store = t.app.connections!.store;
    const connect = (personal: boolean) => {
      const c = store.create({
        runtime: "claude-code",
        authType: "api_key",
        scope: personal ? "personal" : "shared",
        owner: personal ? t.f!.users.owner : null,
        createdBy: t.f!.users.admin.id,
        secret: CLAUDE_KEY,
      });
      store.setTestResult(c.id, "passed", "ok", 1);
      return c;
    };
    const mine = connect(true);
    const shared = connect(false);
    const made = Schedule.parse(
      (await t.req("owner", "POST", "/api/schedules", { ...create, useShared: true })).json(),
    );
    expect(made.settings.useShared).toBe(true);
    const runOnce = async () => {
      const r = ScheduleRun.parse((await t.req("owner", "POST", `/api/schedules/${made.id}/run`)).json().run);
      await until(() => t.finished(r.id) && t.runRow(r.id).notified_at !== null);
      return r;
    };
    const first = await runOnce();
    const convId = t.app.schedules!.store.byId(made.id)!.conversation_id!;
    const connOf = (runId: string) =>
      (
        t.sql.prepare(`select connection_id as c from runs where id = ?`).get(t.runRow(runId).output_ref) as {
          c: string;
        }
      ).c;
    expect(connOf(first.id)).toBe(shared.id);
    // The conversation now remembers "공용으로 쓰기"; the schedule is set back to personal.
    expect(t.app.conversations!.get(convId)!.useShared).toBe(true);
    const patched = await t.req("owner", "PATCH", `/api/schedules/${made.id}`, { useShared: false });
    expect(patched.statusCode).toBe(200);
    const second = await runOnce();
    expect(t.runRow(second.id).status).toBe("succeeded");
    expect(connOf(second.id)).toBe(mine.id);
    // Shared access revoked while the schedule asks for it: the warning and the run say the same (both refused).
    await t.req("owner", "PATCH", `/api/schedules/${made.id}`, { useShared: true });
    t.app.connections!.store.setPolicy(t.f!.users.owner.id, {
      runtime: "claude-code",
      allowed: true,
      models: "all",
      efforts: "all",
      allowPersonal: true,
      allowShared: false,
    });
    const row = t.app.schedules!.store.byId(made.id)!;
    expect(t.app.schedules!.warnings!.check(row.next_run_at! - 600_000)).toBe(1);
    const third = await runOnce();
    expect(t.runRow(third.id)).toMatchObject({ status: "failed", error_code: "not_allowed" });
    // And back to personal: usable for both.
    await t.req("owner", "PATCH", `/api/schedules/${made.id}`, { useShared: false });
    t.sql.prepare(`update schedules set next_run_at = next_run_at + 86400000 where id = ?`).run(made.id);
    const next = t.app.schedules!.store.byId(made.id)!.next_run_at!;
    expect(t.app.schedules!.warnings!.check(next - 600_000)).toBe(0);
    const fourth = await runOnce();
    expect(t.runRow(fourth.id).status).toBe("succeeded");
    expect(connOf(fourth.id)).toBe(mine.id);
  });

  it("only the selected skills, of those only what the owner may use now — in the tool list and at the call", async () => {
    const t = await world({
      runTools: true,
      script: (input) =>
        input.text === "call kr"
          ? [{ call: "kr_quote", input: { code: "005930" } }, { text: "done" }]
          : reply("ok"),
    });
    const make = async (skills: string[], prompt = "x") => {
      const r = await t.req("owner", "POST", "/api/schedules", { ...create, prompt, skills });
      expect(r.statusCode).toBe(201);
      return Schedule.parse(r.json());
    };
    const runOf = async (made: Schedule) => {
      const r = ScheduleRun.parse((await t.req("owner", "POST", `/api/schedules/${made.id}/run`)).json().run);
      await until(() => t.finished(r.id));
      return { tools: t.runtime.contexts.at(-1)!.tools, made, run: r };
    };
    const toolsOf = async (skills: string[], prompt = "x") => runOf(await make(skills, prompt));
    const finance = (tools: string[]) => tools.filter((x) => /^(kr|us|sec|dart)_|^finance_chart$/.test(x));
    // Nothing selected: no skill and no finance tool (the built-in tools stay).
    const none = await toolsOf([]);
    expect(finance(none.tools)).toEqual([]);
    expect(none.tools.filter((x) => x.startsWith("skill_"))).toEqual([]);
    expect(none.tools).toContain("artifact_create");
    // US only: the us_* tools and the chart, no Korean ones.
    const us = await toolsOf(["us-stock-skill"]);
    expect(finance(us.tools).some((x) => x.startsWith("us_"))).toBe(true);
    expect(us.tools).toContain("finance_chart");
    expect(finance(us.tools).some((x) => x.startsWith("kr_"))).toBe(false);
    // A direct call of a tool outside the selection is refused (the MCP server checks the run's scope).
    const direct = await toolsOf(["us-stock-skill"], "call kr");
    const convId = t.app.schedules!.store.byId(direct.made.id)!.conversation_id!;
    const result = t
      .messagesOf(convId)
      .at(-1)!
      .parts.find((p) => p.type === "tool_result");
    expect(result).toMatchObject({ isError: true });
    // Not even offered on the MCP server for this run's token.
    expect(JSON.stringify(result)).toContain("Tool kr_quote not found");
    // A permission taken away before the run is honoured: Korean selected but no longer allowed.
    const krMade = await make(["kr-stock-skill"]);
    t.sql
      .prepare(`update users set permissions = ? where id = ?`)
      .run(
        JSON.stringify({ runtimes: ["claude-code", "codex"], models: "all", skills: ["us-stock-skill"] }),
        t.f!.users.owner.id,
      );
    const kr = await runOf(krMade);
    expect(finance(kr.tools)).toEqual([]);
    // And checked again at the call (a permission or scope that changes between the list and the call).
    type Host = {
      runTool(n: string, i: object, s: object): Promise<{ ok: boolean; code?: string }>;
      runSkill(n: string, i: object, s: object): Promise<{ ok: boolean; code?: string }>;
    };
    // Every skill allowed again: only the scope refuses now.
    t.sql
      .prepare(`update users set permissions = ? where id = ?`)
      .run(
        JSON.stringify({ runtimes: ["claude-code", "codex"], models: "all", skills: "all" }),
        t.f!.users.owner.id,
      );
    const host = (t.app.mcp as unknown as { host(): Host }).host();
    const scope = { userId: t.f!.users.owner.id, conversationId: convId, runId: "r" };
    expect(
      await host.runTool("kr_quote", { code: "005930" }, { ...scope, skills: ["us-stock-skill"] }),
    ).toEqual({
      ok: false,
      code: "finance_not_allowed",
    });
    expect(await host.runSkill("selftest", { text: "a" }, { ...scope, skills: [] })).toEqual({
      ok: false,
      code: "skill_not_allowed",
    });
    expect(
      (await host.runSkill("selftest", { text: "a" }, { ...scope, skills: ["selftest"] })).code,
    ).not.toBe("skill_not_allowed");
  });
});

describe("a result that leaves the history takes its '새 결과' along (review #116)", () => {
  it("regenerated, or an earlier message edited: the marker is clean; a stale seen and a newer result are safe", async () => {
    const t = await world({ script: () => reply("결과") });
    const made = Schedule.parse((await t.req("owner", "POST", "/api/schedules", create)).json());
    const runOnce = async () => {
      const r = ScheduleRun.parse((await t.req("owner", "POST", `/api/schedules/${made.id}/run`)).json().run);
      await until(() => t.finished(r.id) && t.runRow(r.id).notified_at !== null);
      return t.runRow(r.id).result_ref!;
    };
    const conv = async () =>
      Conversation.parse(
        (
          await t.req(
            "owner",
            "GET",
            `/api/conversations/${t.app.schedules!.store.byId(made.id)!.conversation_id}`,
          )
        ).json(),
      );
    const chatEnd = async () => {
      const c = await conv();
      await until(() => !t.app.runs!.active(c.id));
    };
    // The view never managed to show it (seen not called); the owner regenerates the result.
    const r1 = await runOnce();
    const c = await conv();
    expect(c).toMatchObject({ newResult: true, newResultMessageId: r1 });
    const regen = await t.req("owner", "POST", `/api/conversations/${c.id}/messages/${r1}/regenerate`, {});
    expect(regen.statusCode).toBe(200);
    await chatEnd();
    expect(await conv()).toMatchObject({ newResult: false, newResultMessageId: null });
    // Again, and this time an earlier message is edited (the result is cut off with it).
    const r2 = await runOnce();
    expect((await conv()).newResultMessageId).toBe(r2);
    const firstUser = t.messagesOf(c.id).find((m) => m.role === "user")!;
    const edit = await t.req("owner", "POST", `/api/conversations/${c.id}/messages/${firstUser.id}/edit`, {
      lastSeq: 9999,
      text: "고쳐서",
    });
    expect(edit.statusCode).toBe(200);
    await chatEnd();
    expect((await conv()).newResult).toBe(false);
    // Another tab: a seen request for a result an edit already cut off changes nothing (and breaks nothing).
    const r3 = await runOnce();
    const user3 = t
      .messagesOf(c.id)
      .filter((m) => m.role === "user")
      .at(-1)!;
    await t.req("owner", "POST", `/api/conversations/${c.id}/messages/${user3.id}/edit`, {
      lastSeq: 9999,
      text: "다른 탭",
    });
    await chatEnd();
    const late = await t.req("owner", "POST", `/api/conversations/${c.id}/result-seen`, { messageId: r3 });
    expect(Conversation.parse(late.json()).newResult).toBe(false);
    // Only the result that leaves: a marker on a message before the cut stays.
    const r4 = await runOnce();
    const before = t.messagesOf(c.id).find((m) => m.role === "assistant")!;
    t.app.conversations!.markNewResult(c.id, before.id);
    const tail = t
      .messagesOf(c.id)
      .filter((m) => m.role === "user")
      .at(-1)!;
    expect(tail.id).not.toBe(before.id);
    await t.req("owner", "POST", `/api/conversations/${c.id}/messages/${tail.id}/edit`, {
      lastSeq: 9999,
      text: "끝만",
    });
    await chatEnd();
    expect(await conv()).toMatchObject({ newResult: true, newResultMessageId: before.id });
    expect(r4).not.toBe(before.id);
  });
});

describe("a result saved after it left the history is no '새 결과' (review #116)", () => {
  it("save failed → the owner regenerates → the engine's retry saves: referenced, not marked", async () => {
    let failed = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = await world({
      script: () => reply("원래 답"),
      wrap: (h) => ({
        ...bind(h),
        saveResult: async (c, o) => {
          if (!failed) {
            failed = true;
            throw new Error("injected");
          }
          await gate;
          return h.saveResult(c, o);
        },
      }),
    });
    const { s, run } = await runNow(t);
    await until(() => failed);
    const convId = t.app.schedules!.store.byId(s.id)!.conversation_id!;
    const answer = t.runRow(run.id).output_ref
      ? t.app.runs!.get(t.runRow(run.id).output_ref!)!.assistantMessageId
      : "";
    const regen = await t.req(
      "owner",
      "POST",
      `/api/conversations/${convId}/messages/${answer}/regenerate`,
      {},
    );
    expect(regen.statusCode).toBe(200);
    await until(() => !t.app.runs!.active(convId));
    release();
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null);
    expect(t.runRow(run.id).result_ref).toBe(answer);
    expect(t.app.conversations!.message(convId, answer)!.active).toBe(false);
    expect(t.notes(t.f!.users.owner.id).map((n) => n.url)).toEqual([`/c/${convId}`]);
    expect(
      Conversation.parse((await t.req("owner", "GET", `/api/conversations/${convId}`)).json()),
    ).toMatchObject({
      newResult: false,
      newResultMessageId: null,
    });
    // The next run is marked as usual.
    const next = ScheduleRun.parse((await t.req("owner", "POST", `/api/schedules/${s.id}/run`)).json().run);
    await until(() => t.finished(next.id));
    expect(
      Conversation.parse((await t.req("owner", "GET", `/api/conversations/${convId}`)).json()),
    ).toMatchObject({
      newResult: true,
      newResultMessageId: t.runRow(next.id).result_ref,
    });
  });

  it("the server dies before saving → an earlier question is edited → the restart saves: not marked, nothing else touched", async () => {
    const db = createTestDb();
    let reached = false;
    const a = await world({
      db,
      script: () => reply("원래 답"),
      wrap: (h) => ({ ...bind(h), saveResult: () => ((reached = true), never()) }),
    });
    const { s, run } = await runNow(a);
    await until(() => reached);
    await a.app.close();
    closers.splice(closers.indexOf(closers.at(-1)!), 1);
    const convId = a.app.schedules!.store.byId(s.id)!.conversation_id!;
    const user = a.messagesOf(convId).find((m) => m.role === "user")!;
    const answer = a.app.runs!.get(a.runRow(run.id).output_ref!)!.assistantMessageId;
    expect(a.app.conversations!.edit(convId, user.id, "고친 질문")).toBeDefined();
    const b = await world({ db, script: () => reply("x"), family: false });
    await until(() => b.finished(run.id) && b.runRow(run.id).notified_at !== null);
    expect(b.runRow(run.id).result_ref).toBe(answer);
    expect(b.app.conversations!.get(convId)).toMatchObject({ newResultAt: null, newResultMessageId: null });
    // Its notification opens the conversation, not a message that is no longer there.
    expect(b.notes(a.f!.users.owner.id).map((n) => n.url)).toEqual([`/c/${convId}`]);
  });
});

describe("#340 a result conversation whose file places are all taken: the next run goes on in a new one", () => {
  it("C1 · a document every run, 25 runs: 1–20 in the first conversation, 21–25 in one new one — 25 stored, none refused, the first one's 20 kept", async () => {
    const t = await world({ docs: true, script: () => [makeDoc, ...reply("보고서를 만들었어요")] });
    const made = await t.req("owner", "POST", "/api/schedules", create);
    expect(made.statusCode).toBe(201);
    const s = Schedule.parse(made.json());
    const used: string[] = [];
    for (let i = 0; i < 25; i++) {
      expect((await runSaved(t, s.id)).status).toBe("succeeded");
      used.push(await conversationOf(t, s.id));
    }
    const [first, second] = [...new Set(used)] as [string, string];
    expect(new Set(used).size).toBe(2);
    expect(used.slice(0, 20)).toEqual(Array<string>(20).fill(first));
    expect(used.slice(20)).toEqual(Array<string>(5).fill(second));
    // 25 documents — one per run, every one stored: 20 in the first conversation, 5 in the new one.
    const kept = t.app.files!.list(first);
    const moved = t.app.files!.list(second);
    expect([kept.length, moved.length]).toEqual([FILE_LIMITS.perConversation, 5]);
    for (const f of [...kept, ...moved]) expect([f.kind, f.uploadId]).toEqual(["docx", null]);
    // No call was refused (doc_too_many_files or anything else).
    const results = [...toolResults(t, first), ...toolResults(t, second)];
    expect(results.length).toBe(25);
    expect(results.filter((p) => p.type === "tool_result" && p.isError)).toEqual([]);
    // The new one is the owner's schedule conversation, titled with the schedule's name.
    const conv = Conversation.parse((await t.req("owner", "GET", `/api/conversations/${second}`)).json());
    expect(conv).toMatchObject({ kind: "schedule", title: "아침 브리핑" });
    // The full one stays as it was: its 20 runs' turns and its 20 files, each downloadable.
    expect(t.messagesOf(first).filter((m) => m.role === "assistant").length).toBe(20);
    for (const f of kept)
      expect((await t.req("owner", "GET", `/api/files/${f.id}/content`)).statusCode).toBe(200);
  }, 120_000);

  it("C2 · a conversation full of the owner's uploads: the next run goes on in a new one and stores its first document there", async () => {
    const turns = scripted((n) => (n === 1 ? reply("첫 결과") : [makeDoc, ...reply("보고서를 만들었어요")]));
    const t = await world({ docs: true, script: turns.script });
    const made = await t.req("owner", "POST", "/api/schedules", create);
    const s = Schedule.parse(made.json());
    expect((await runSaved(t, s.id)).status).toBe("succeeded");
    const first = await conversationOf(t, s.id);
    // The owner fills its places with uploads (not sent — they take places all the same).
    for (let i = 0; i < FILE_LIMITS.perConversation; i++)
      await upload(t, first, `메모${i}.txt`, `메모 ${i}\n`);
    expect(t.app.files!.placesTaken(first)).toBe(FILE_LIMITS.perConversation);
    expect((await runSaved(t, s.id)).status).toBe("succeeded");
    const second = await conversationOf(t, s.id);
    expect(second).not.toBe(first);
    // The run's turn and its document are in the new conversation.
    expect(t.messagesOf(second).map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(t.app.files!.list(second).map((f) => [f.kind, f.uploadId])).toEqual([["docx", null]]);
    expect(toolResults(t, second).filter((p) => p.type === "tool_result" && p.isError)).toEqual([]);
    // The full one is as it was: the first run's turn and the 20 uploads, nothing added.
    expect(t.messagesOf(first).map((m) => m.role)).toEqual(["user", "assistant"]);
    const kept = t.app.files!.list(first);
    expect(kept.length).toBe(FILE_LIMITS.perConversation);
    expect(kept.every((f) => f.uploadId !== null)).toBe(true);
  });
});

describe("#297: a result that cannot be stored at all still ends the run (PR #346 r2)", () => {
  /** Only a text part's own structure holds it: the answer, and the failure notice after it, can never be stored. */
  const STRUCTURE = '[{"type":"text","text":"';
  const add = (v: string) => {
    knownSecrets.add(v);
    closers.push(() => knownSecrets.remove(v));
  };

  it("the answer refused mid-run, the retry's too, then the failure notice: failed, saved without a message, notified, finished", async () => {
    const gate = `s297-${crypto.randomUUID()}`;
    closers.push(() => releaseGate(gate));
    const turns = scripted((n) => (n === 1 ? [{ text: "처음 " }, { gate }, ...reply("끝")] : reply("둘째")));
    const t = await world({ script: turns.script });
    const { s, run } = await runNow(t);
    let conv = "";
    // The first attempt's partial answer stored (the run waits at its gate).
    await until(() => {
      const a = t.sql
        .prepare("select conversation_id as c from schedule_attempts where schedule_run_id = ?")
        .get(run.id) as { c: string } | undefined;
      conv = a?.c ?? "";
      return !!conv && t.text(t.messagesOf(conv).at(-1)?.parts ?? []).includes("처음");
    }, 20_000);
    add(STRUCTURE);
    releaseGate(gate);
    await until(() => t.finished(run.id) && t.runRow(run.id).notified_at !== null, 20_000);
    const row = t.runRow(run.id);
    expect([row.status, row.result_ref]).toEqual(["failed", null]);
    // Both attempts' chat runs failed (their answers refused); the owner was told the schedule failed.
    expect(t.chatRuns(conv).map((r) => r.status)).toEqual(["failed", "failed"]);
    expect(t.notes(t.f!.users.owner.id).map((n) => n.kind)).toEqual(["schedule_failed"]);
    // No "새 결과" for a result of no message (PR #346 r3): nothing an ack without a message could stand for.
    expect(t.app.conversations!.get(conv)).toMatchObject({ newResultAt: null, newResultMessageId: null });
    // The next result, a real one, is marked — and only its own ack clears it, never another's.
    knownSecrets.remove(STRUCTURE);
    const next = await runSaved(t, s.id);
    expect(next.status).toBe("succeeded");
    const marked = t.app.conversations!.get(conv)!;
    expect(marked.newResultMessageId).toBe(next.result_ref);
    expect(t.app.conversations!.clearNewResult(conv, "an-older-result")).toBe(false);
    expect(t.app.conversations!.get(conv)!.newResultMessageId).toBe(next.result_ref);
    expect(t.app.conversations!.clearNewResult(conv, next.result_ref!)).toBe(true);
  });

  it("in a new conversation after the full one (#340): the same — failed, saved without a message, notified, finished", async () => {
    const t = await world({ docs: true, script: () => reply("결과") });
    const made = await t.req("owner", "POST", "/api/schedules", create);
    expect(made.statusCode).toBe(201);
    const s = Schedule.parse(made.json());
    expect((await runSaved(t, s.id)).status).toBe("succeeded");
    const first = await conversationOf(t, s.id);
    for (let i = 0; i < FILE_LIMITS.perConversation; i++)
      await upload(t, first, `메모${i}.txt`, `메모 ${i}\n`);
    add(STRUCTURE);
    const row = await runSaved(t, s.id);
    expect([row.status, row.result_ref]).toEqual(["failed", null]);
    const second = await conversationOf(t, s.id);
    expect(second).not.toBe(first);
    expect(t.notes(t.f!.users.owner.id).map((n) => n.kind)).toEqual([
      "schedule_succeeded",
      "schedule_failed",
    ]);
  }, 60_000);
});
