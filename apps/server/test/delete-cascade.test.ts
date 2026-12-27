import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, type Message, type Run, type Share } from "@agentlee/shared";
import { buildApp, type BuildOptions } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, openDb, runMigrations, type Db } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { ClaudeAdapter } from "../src/runtime/claude.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { inProcessExtractor, ocrCapability } from "../src/files/extract.js";
import { SourceStore } from "../src/web/sources.js";
import { CitationStore } from "../src/citations/store.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { createBackup, DB_FILE, deletedFolders } from "../src/backup/backup.js";
import { restoreBackup } from "../src/backup/restore.js";
import { ConversationPurge, RECONCILE_PENDING_KEY } from "../src/conversations/purge.js";
import { ConversationStore } from "../src/conversations/store.js";
import { noteStarted } from "../src/runtime/forget.js";
import { readKey } from "../src/secrets/markers.js";
import { caseInsensitive } from "../src/storage/data-lock.js";
import { CODEX_MODELS, CodexAdapter } from "../src/runtime/codex.js";
import { replayQuery, sdk, type ReplayLog } from "./helpers/claude-replay.js";
import { cx, neverCreated, newLog, replaySpawn } from "./helpers/codex-replay.js";
import { CLAUDE_KEY, CODEX_KEY } from "./helpers/context-harness.js";
import { findSnippet, verifyStats } from "../src/citations/verify.js";
import { logLine, plantLog } from "./helpers/tool-logs.js";

/**
 * Deleting a conversation (#54, PRD NFR 개인정보 · FR-2.1): afterwards nothing of it is in the database or under
 * `data/` (the encrypted backups live outside it) — rows, files on disk, extracted text, artifacts, sources, shares
 * and their snapshots and receipts, notifications, runtime session state, and the bytes in the database file and its
 * WAL. A fork made from it is the forker's own and stays.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const IN_PROCESS = inProcessExtractor(() => ocrCapability(path.join(os.tmpdir(), "agentlee-test-ocr-lang")));

/** Markers of what the original holds: `SHARED_*` is in the snapshot (and so in the fork), `PRIVATE_*` is not. */
const tag = (name: string) => `${name}-${crypto.randomUUID().slice(0, 8)}`;

type World = Awaited<ReturnType<typeof world>>;

async function world(
  o: {
    dataDir?: string;
    db?: Db;
    forget?: (id: string, dir: string) => Promise<void>;
    script?: ConstructorParameters<typeof FakeRuntime>[0];
    extra?: Partial<BuildOptions>;
  } = {},
) {
  const dataDir = o.dataDir ?? fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-delete-"));
  if (!o.dataDir) cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  fs.mkdirSync(dataDir, { recursive: true });
  // The data folder's own database file: what the checks below read byte for byte, WAL included.
  const db = o.db ?? openDb(path.join(dataDir, "agentlee.db"));
  if (!o.db) {
    runMigrations(db);
    cleanups.push(() => db.$client.close());
  }
  const fake = new FakeRuntime(o.script ?? { script: (input) => [{ text: `답: ${input.text}` }] });
  // Its sessions live in memory; the on-disk state of a real runtime's session is Claude's layout (planted below).
  const claude = new ClaudeAdapter({ connection: () => undefined });
  const fakeForget = fake.forget.bind(fake);
  fake.forget = async (id: string, dir?: string, opts?: { stillOrphan?: () => boolean }) => {
    await fakeForget(id);
    if (o.forget) await o.forget(id, dir!);
    else await claude.forget(id, dir!, opts);
  };
  // What it keeps on disk, for the start-up reconciliation: Claude's layout too.
  (fake as { storedSessions?: (dir: string) => string[] }).storedSessions = (dir) =>
    claude.storedSessions(dir);
  const runtimes = new RuntimeRegistry();
  runtimes.register(fake);
  const app: App = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    extract: { runner: IN_PROCESS },
    purge: { retryMs: 20, maxRetryMs: 40 },
    ...o.extra,
  });
  cleanups.push(() => app.close());
  const f = await createFamily(app);
  await app.ready();
  const as = (cookie: string) => {
    const h = { host: "localhost:3000", cookie, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
    return {
      get: (url: string) => app.inject({ url, headers: { host: "localhost:3000", cookie } }),
      send: (method: "POST" | "PATCH" | "PUT" | "DELETE", url: string, payload: object = {}) =>
        app.inject({ method, url, headers: h, payload }),
    };
  };
  const owner = as(f.cookies.owner);
  const viewer = as(f.cookies.shared);
  const waitRun = async (id: string) => {
    for (let i = 0; i < 500; i++) {
      const r = (await owner.get(`/api/runs/${id}`)).json<Run>();
      if (r.endedAt !== null) return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("run did not finish");
  };
  const say = async (conversationId: string, text: string, fileIds?: string[]) => {
    const r = await owner.send("POST", `/api/conversations/${conversationId}/messages`, {
      text,
      ...(fileIds ? { fileIds } : {}),
    });
    expect(r.statusCode).toBe(201);
    const body = r.json<{ message: Message; assistant: Message; run: Run }>();
    await waitRun(body.run.id);
    return body;
  };
  const upload = async (conversationId: string, text: string) => {
    const tmp = app.files!.tempFile();
    fs.writeFileSync(tmp, text);
    const row = await app.files!.add({
      userId: f.users.owner.id,
      conversationId,
      uploadId: crypto.randomUUID(),
      name: "메모.txt",
      kind: "txt",
      bytes: Buffer.byteLength(text),
      sha256: crypto.createHash("sha256").update(text).digest("hex"),
      tmp,
    });
    app.fileExtracts!.enqueue(row.id); // as the upload route does
    return row.id;
  };
  const sources = new SourceStore(db);
  const citations = new CitationStore(db);
  const cite = (conversationId: string, runId: string, url: string, body: string) => {
    const scope = { userId: f.users.owner.id, conversationId, runId };
    const src = sources.addPage(scope, {
      url,
      finalUrl: url,
      title: url,
      site: "example.com",
      contentType: "text/html",
      body,
      truncated: false,
    })!;
    citations.cite(scope, { sourceId: src.id, snippet: body.slice(0, 40) });
  };
  /**
   * A runtime session of the conversation as a real runtime keeps it: a row, and Claude's files in the connection
   * folder of the owner (`runtimes/<connection>/<user>/config/projects/…/<id>.jsonl`, our note in `-meta`).
   */
  const session = (conversationId: string, text: string) => {
    const id = crypto.randomUUID();
    const dir = path.join(dataDir, "runtimes", "conn-1", f.users.owner.id);
    const project = path.join(dir, "config", "projects", "-work");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, `${id}.jsonl`), JSON.stringify({ message: text }));
    fs.mkdirSync(`${dir}-meta`, { recursive: true });
    fs.writeFileSync(
      path.join(`${dir}-meta`, `${id}.json`),
      JSON.stringify({ systemPrompt: text, costUsd: 0 }),
    );
    db.$client
      .prepare(
        `INSERT INTO runtime_sessions (id, conversation_id, runtime, connection_id, external_session_id,
           conversation_revision) VALUES (?, ?, 'claude-code', 'conn-1', ?, 0)`,
      )
      .run(crypto.randomUUID(), conversationId, id);
    return { id, file: path.join(project, `${id}.jsonl`), meta: path.join(`${dir}-meta`, `${id}.json`) };
  };
  return { fake, app, db, f, dataDir, owner, viewer, say, upload, cite, session, waitRun };
}

/** Every row of every table, as text. */
function dumpDb(db: Db): string {
  const tables = db.$client
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  return tables
    .map((t) => `${t.name}: ${JSON.stringify(db.$client.prepare(`SELECT * FROM "${t.name}"`).all())}`)
    .join("\n");
}

/** Files under `dir` (recursively, links not followed) whose bytes contain `marker`. */
function filesWith(dir: string, marker: string): string[] {
  const out: string[] = [];
  const needle = Buffer.from(marker, "utf8");
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && fs.readFileSync(p).includes(needle)) out.push(path.relative(dir, p));
    }
  };
  walk(dir);
  return out;
}

/** The conversation, built up: two turns, files with extracted text, an artifact, sources, a snapshot share. */
async function fullConversation(w: World) {
  const m = {
    sharedAsk: tag("SHARED-ASK"),
    sharedFile: tag("SHARED-FILE"),
    sharedArt: tag("SHARED-ART"),
    privateAsk: tag("PRIVATE-ASK"),
    privateFile: tag("PRIVATE-FILE"),
    privateArt: tag("PRIVATE-ART"),
    privateSrc: tag("PRIVATE-SRC"),
    sharedSrc: tag("SHARED-SRC"),
    privateSummary: tag("PRIVATE-SUMMARY"),
    privateNote: tag("PRIVATE-NOTE"),
    privateSession: tag("PRIVATE-SESSION"),
  };
  const c = w.app.conversations!.create(w.f.users.owner.id, { title: "과학 보고서" });
  const f1 = await w.upload(c.id, `첫 파일 ${m.sharedFile}`);
  const t1 = await w.say(c.id, `질문 ${m.sharedAsk}`, [f1]);
  const { artifact } = w.app.artifacts!.create(
    { userId: w.f.users.owner.id, conversationId: c.id, runId: t1.run.id },
    { kind: "markdown", title: "표", content: `v1 ${m.sharedArt}` },
  );
  w.cite(c.id, t1.run.id, "https://a.example/1", `사과는 빨갛다고 한다 ${m.sharedSrc} 그렇다고 한다.`);
  const f2 = await w.upload(c.id, `둘째 파일 ${m.privateFile}`);
  const t2 = await w.say(c.id, `질문 ${m.privateAsk}`, [f2]);
  w.app.artifacts!.update(
    { userId: w.f.users.owner.id, conversationId: c.id, runId: t2.run.id },
    artifact.id,
    { content: `v2 ${m.privateArt}` },
  );
  w.cite(c.id, t2.run.id, "https://b.example/2", `바나나는 노랗다고 한다 ${m.privateSrc} 그렇다고 한다.`);
  await w.app.fileExtracts!.idle();
  expect(dumpDb(w.db)).toContain(m.privateFile); // extracted: the text is in file_segments
  w.db.$client
    .prepare(
      `INSERT INTO conversation_summaries (id, conversation_id, through_message_id, through_seq, covered_hash, summary,
         runtime, model) VALUES (?, ?, ?, 1, 'h', ?, 'claude-code', 'fake-large')`,
    )
    .run(crypto.randomUUID(), c.id, t1.assistant.id, `요약 ${m.privateSummary}`);
  const rt = w.session(c.id, `세션 ${m.privateSession}`);
  // The snapshot share: turn 1 only. The viewer opens it (read receipt) and forks it.
  const sr = await w.owner.send("POST", `/api/conversations/${c.id}/shares`, {
    target: { audience: "users", userIds: [w.f.users.shared.id] },
    mode: "snapshot",
    boundaryMessageId: t1.assistant.id,
  });
  expect(sr.statusCode).toBe(201);
  const share = sr.json<Share>();
  expect((await w.viewer.get(`/api/shares/${share.id}/view`)).statusCode).toBe(200);
  const fr = await w.viewer.send("POST", `/api/shares/${share.id}/fork`);
  expect(fr.statusCode).toBe(201);
  const fork = fr.json<{ conversation: { id: string } }>().conversation;
  // A schedule result's notification quotes the reply; the viewer got "가족이 공유했어요".
  w.app.notifications!.publish(w.f.users.owner.id, {
    kind: "schedule_succeeded",
    scheduleName: "아침 요약",
    summary: `결과 ${m.privateNote}`,
    url: `/c/${c.id}#m-${t2.assistant.id}`,
    ref: { kind: "conversation", id: c.id },
  });
  return { c, m, f1, f2, t1, t2, artifact, share, fork, rt };
}

describe("deleting a conversation (#54)", () => {
  it("leaves nothing of it in the database or under data/ — the fork stays, until its owner deletes it too", async () => {
    const w = await world();
    const x = await fullConversation(w);
    // Another conversation of the owner, with its own session and notification: untouched by the delete.
    const other = w.app.conversations!.create(w.f.users.owner.id, { title: "다른 대화" });
    const keepAsk = tag("KEEP-ASK");
    await w.say(other.id, `질문 ${keepAsk}`);
    const keepSession = w.session(other.id, `세션 ${keepAsk}`);
    w.app.notifications!.publish(w.f.users.owner.id, {
      kind: "schedule_succeeded",
      scheduleName: "저녁",
      summary: "다른 결과",
      url: `/c/${other.id}`,
      ref: { kind: "conversation", id: other.id },
    });
    const notes = () =>
      w.db.$client
        .prepare("SELECT user_id AS u, kind, ref_kind AS k, ref_id AS r FROM notifications")
        .all() as {
        u: string;
        kind: string;
        k: string;
        r: string;
      }[];
    expect(notes().filter((n) => n.r === x.c.id || n.r === x.share.id)).toHaveLength(2);
    const ownerFiles = path.join(w.dataDir, "files", w.f.users.owner.id, x.c.id);
    expect(fs.readdirSync(ownerFiles)).toHaveLength(2);
    const before = dumpDb(w.db);
    for (const [k, marker] of Object.entries(x.m))
      if (k !== "privateSession") expect(before, k).toContain(marker);
    expect(filesWith(w.dataDir, x.m.privateSession)).not.toEqual([]);
    // On disk too, before: the database file or its WAL holds the text (what the byte checks below rely on).
    expect(filesWith(w.dataDir, x.m.privateAsk).filter((p) => p.startsWith("agentlee.db"))).not.toEqual([]);
    const count = (sql: string) => (w.db.$client.prepare(sql).get(x.c.id) as { n: number }).n;
    const SCOPED = {
      // The snapshot's list is immutable (a trigger refuses UPDATE): it goes with its share — DELETE, by cascade.
      share_snapshots:
        "SELECT count(*) AS n FROM share_snapshots s JOIN shares h ON h.id = s.share_id WHERE h.conversation_id = ?",
      share_views:
        "SELECT count(*) AS n FROM share_views s JOIN shares h ON h.id = s.share_id WHERE h.conversation_id = ?",
      share_targets:
        "SELECT count(*) AS n FROM share_targets s JOIN shares h ON h.id = s.share_id WHERE h.conversation_id = ?",
      file_segments:
        "SELECT count(*) AS n FROM file_segments s JOIN files f ON f.id = s.file_id WHERE f.conversation_id = ?",
      artifact_versions:
        "SELECT count(*) AS n FROM artifact_versions v JOIN artifacts a ON a.id = v.artifact_id WHERE a.conversation_id = ?",
    };
    for (const [k, q] of Object.entries(SCOPED)) expect(count(q), k).toBeGreaterThan(0);
    const snapshotRows = (
      w.db.$client.prepare("SELECT count(*) AS n FROM share_snapshots").get() as { n: number }
    ).n;

    expect((await w.owner.send("DELETE", `/api/conversations/${x.c.id}`)).statusCode).toBe(200);
    await w.app.purge!.idle();
    await w.app.storedRescrub!.idle();

    expect(
      (w.db.$client.prepare("SELECT count(*) AS n FROM share_snapshots").get() as { n: number }).n,
    ).toBeLessThan(snapshotRows);
    expect(
      (
        w.db.$client
          .prepare("SELECT count(*) AS n FROM share_snapshots WHERE share_id = ?")
          .get(x.share.id) as {
          n: number;
        }
      ).n,
    ).toBe(0);
    // Through the API: gone for the owner and the viewer.
    expect((await w.owner.get(`/api/conversations/${x.c.id}`)).statusCode).toBe(404);
    expect((await w.owner.get(`/api/files/${x.f2}/content`)).statusCode).toBe(404);
    expect((await w.owner.get(`/api/artifacts/${x.artifact.id}`)).statusCode).toBe(404);
    expect((await w.viewer.get(`/api/shares/${x.share.id}/view`)).statusCode).toBe(404);
    // Notifications about it went, whoever had them; the other conversation's stays.
    expect(notes().filter((n) => n.r === x.c.id || n.r === x.share.id)).toEqual([]);
    expect(notes().filter((n) => n.r === other.id)).toHaveLength(1);
    // The runtime session's state went; the other conversation's did not.
    expect(fs.existsSync(x.rt.file)).toBe(false);
    expect(fs.existsSync(x.rt.meta)).toBe(false);
    expect(fs.existsSync(keepSession.file)).toBe(true);
    expect(w.app.purge!.pendingFor()).toBe(0);
    // Its upload folder went.
    expect(fs.existsSync(ownerFiles)).toBe(false);

    // Nowhere: no row of any table, no byte of any file under data/ (database file and WAL included).
    const dump = dumpDb(w.db);
    for (const [k, marker] of Object.entries(x.m))
      if (k.startsWith("private") || k === "sharedSrc") {
        expect(dump, k).not.toContain(marker);
        expect(filesWith(w.dataDir, marker), k).toEqual([]);
      }
    // No row keeps a pointer that names it, except ids-only bookkeeping: usage/cost, the error list, fork provenance.
    for (const table of ["messages", "files", "file_segments", "artifacts", "artifact_versions", "shares"])
      expect(
        dump.split("\n").find((l) => l.startsWith(`${table}:`)),
        table,
      ).not.toContain(x.c.id);
    // The fork is the viewer's: messages, its file's bytes, its artifact — all still there.
    const forkMsgs = (await w.viewer.get(`/api/conversations/${x.fork.id}/messages`)).json<{
      items: Message[];
    }>().items;
    expect(JSON.stringify(forkMsgs)).toContain(x.m.sharedAsk);
    const forkFiles = (await w.viewer.get(`/api/conversations/${x.fork.id}/files`)).json<{
      items: { id: string }[];
    }>().items;
    expect(forkFiles).toHaveLength(1);
    expect((await w.viewer.get(`/api/files/${forkFiles[0]!.id}/content`)).body).toContain(x.m.sharedFile);
    expect(dump).toContain(x.m.sharedArt);
    // The other conversation is whole.
    expect(dump).toContain(keepAsk);

    // The forker deletes the fork: then the shared part is gone as well.
    expect((await w.viewer.send("DELETE", `/api/conversations/${x.fork.id}`)).statusCode).toBe(200);
    await w.app.purge!.idle();
    await w.app.storedRescrub!.idle();
    const after = dumpDb(w.db);
    for (const marker of [x.m.sharedAsk, x.m.sharedFile, x.m.sharedArt]) {
      expect(after).not.toContain(marker);
      expect(filesWith(w.dataDir, marker)).toEqual([]);
    }
    expect(after).toContain(keepAsk);
  }, 30_000);

  it("a run going on is stopped first: its stream ends and nothing it writes afterwards lands anywhere", async () => {
    const marker = tag("RUNNING");
    const w = await world({
      script: {
        script: () =>
          Array.from({ length: 100 }, (_, i) => [{ text: `${marker} ${i} ` }, { delayMs: 10 }]).flat(),
      },
    });
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const r = await w.owner.send("POST", `/api/conversations/${c.id}/messages`, { text: "길게" });
    const run = r.json<{ run: Run }>().run;
    await new Promise((res) => setTimeout(res, 80));
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect(w.app.runs!.liveCount()).toBe(0);
    await new Promise((res) => setTimeout(res, 200));
    await w.app.purge!.idle();
    await w.app.storedRescrub!.idle();
    expect(w.app.runs!.get(run.id)).toBeUndefined();
    expect(dumpDb(w.db)).not.toContain(marker);
    expect(filesWith(w.dataDir, marker)).toEqual([]);
  });

  it("crash safety: the session jobs are written with the delete, and a restart works off what was left", async () => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-delete-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, "agentlee.db"));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    const a = await world({ dataDir, db });
    const c = a.app.conversations!.create(a.f.users.owner.id);
    const marker = tag("LEFT");
    const rt = a.session(c.id, marker);
    // The process "dies" right after the commit: the jobs never run in it.
    a.app.purge!.close();
    expect((await a.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect(a.app.conversations!.get(c.id)).toBeUndefined();
    expect(
      db.$client
        .prepare(
          "SELECT runtime, connection_id AS k, external_session_id AS s FROM deletion_jobs WHERE kind = 'runtime_session'",
        )
        .all(),
    ).toEqual([{ runtime: "claude-code", k: "conn-1", s: rt.id }]);
    expect(fs.existsSync(rt.file)).toBe(true);
    await a.app.close();
    // The next start resumes them once ready.
    const b = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes: (() => {
        const r = new RuntimeRegistry();
        const fake = new FakeRuntime();
        const claude = new ClaudeAdapter({ connection: () => undefined });
        fake.forget = (id: string, dir?: string) => claude.forget(id, dir!);
        (fake as { storedSessions?: (dir: string) => string[] }).storedSessions = (dir) =>
          claude.storedSessions(dir);
        r.register(fake);
        return r;
      })(),
    });
    cleanups.push(() => b.close());
    await b.ready();
    await b.purge!.idle();
    expect(fs.existsSync(rt.file)).toBe(false);
    expect(fs.existsSync(rt.meta)).toBe(false);
    expect(b.purge!.pendingFor()).toBe(0);
    await b.storedRescrub!.idle();
    expect(filesWith(dataDir, marker)).toEqual([]);
  });

  it("a session that cannot be forgotten yet is retried with backoff until it is", async () => {
    let fails = 2;
    const calls: string[] = [];
    const w = await world({
      forget: async (id) => {
        calls.push(id);
        if (fails-- > 0) throw new Error("busy");
      },
    });
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const rt = w.session(c.id, "x");
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    for (let i = 0; i < 200 && w.app.purge!.pendingFor() > 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(w.app.purge!.pendingFor()).toBe(0);
    expect(calls).toEqual([rt.id, rt.id, rt.id]);
  });

  it("never follows a linked connection folder (the job stays, retried); a disconnected connection is done at once", async () => {
    const outside = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-outside-"));
    cleanups.push(() => fs.rmSync(outside, { recursive: true, force: true }));
    const calls: string[] = [];
    const w = await world({ forget: async (id) => void calls.push(id) });
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const rt = w.session(c.id, "x");
    // conn-1 replaced by a link elsewhere: not walked, not touched.
    const conn = path.join(w.dataDir, "runtimes", "conn-1");
    fs.renameSync(conn, path.join(outside, "conn-1"));
    fs.symlinkSync(path.join(outside, "conn-1"), conn);
    const c2 = w.app.conversations!.create(w.f.users.owner.id);
    w.db.$client
      .prepare(
        `INSERT INTO runtime_sessions (id, conversation_id, runtime, connection_id, external_session_id,
           conversation_revision) VALUES (?, ?, 'claude-code', 'gone-conn', ?, 0)`,
      )
      .run(crypto.randomUUID(), c2.id, crypto.randomUUID());
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect((await w.owner.send("DELETE", `/api/conversations/${c2.id}`)).statusCode).toBe(200);
    await w.app.purge!.idle();
    expect(calls).toEqual([]);
    // The linked one is not done (nothing was removed); the one without a folder is.
    expect(w.app.purge!.pendingFor(c.id)).toBe(1);
    expect(w.app.purge!.pendingFor(c2.id)).toBe(0);
    expect(
      fs.existsSync(
        path.join(outside, "conn-1", w.f.users.owner.id, "config", "projects", "-work", `${rt.id}.jsonl`),
      ),
    ).toBe(true);
  });

  it("an upload folder that cannot be emptied now stays a job — retried until verified gone, and kept out of backups", async () => {
    const w = await world();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const marker = tag("STUCK-FILE");
    await w.upload(c.id, `파일 ${marker}`);
    await w.app.fileExtracts!.idle();
    const folder = path.join(w.dataDir, "files", w.f.users.owner.id, c.id);
    fs.chmodSync(folder, 0o500); // its files cannot be unlinked now
    cleanups.push(() => {
      if (fs.existsSync(folder)) fs.chmodSync(folder, 0o700);
    });
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    await w.app.purge!.idle();
    expect(w.app.conversations!.get(c.id)).toBeUndefined();
    expect(filesWith(folder, marker)).toHaveLength(1);
    // Tried and not done (a retry may already have come meanwhile on a slow machine — still not done).
    const left = w.db.$client
      .prepare("SELECT kind, attempts FROM deletion_jobs WHERE conversation_id = ?")
      .all(c.id) as { kind: string; attempts: number }[];
    expect(left.map((j) => j.kind)).toEqual(["conversation_files"]);
    expect(left[0]!.attempts).toBeGreaterThanOrEqual(1); // A backup meanwhile never copies what is left there.
    expect(deletedFolders(w.db.$client)).toEqual([`files/${w.f.users.owner.id}/${c.id}`]);
    const backupDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-bk-"));
    cleanups.push(() => fs.rmSync(backupDir, { recursive: true, force: true }));
    const info = await createBackup({
      sqlite: w.db.$client,
      dataDir: w.dataDir,
      backupDir,
      masterKey: crypto.randomBytes(32),
      lock: w.app.fileWrites,
      now: Date.now,
    });
    expect(filesWith(path.join(backupDir, info.id), marker)).toEqual([]);
    // Writable again: the retry removes the files, checks they are gone, and only then is done.
    fs.chmodSync(folder, 0o700);
    for (let i = 0; i < 300 && w.app.purge!.pendingFor(c.id) > 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(w.app.purge!.pendingFor(c.id)).toBe(0);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it("the citation check's cached page text goes with the conversation", async () => {
    const w = await world();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const t = await w.say(c.id, "질문");
    const body = `사과는 빨갛다고 한다 ${tag("CACHED")} 그렇다고 한다.`;
    w.cite(c.id, t.run.id, "https://a.example/c", body);
    const hash = crypto.createHash("sha256").update(body, "utf8").digest("hex");
    const cost = () => {
      const before = verifyStats.normalized;
      findSnippet(body, body.slice(0, 30), hash);
      return verifyStats.normalized - before;
    };
    cost();
    const hit = cost(); // the page from the cache: only the snippet is normalised
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect(cost()).toBeGreaterThan(hit); // normalised again: the cached copy went
  });

  it("a job waits until the dropped runs have really stopped — a timeout is not done", async () => {
    const calls: string[] = [];
    const w = await world({ forget: async (id) => void calls.push(id) });
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const rt = w.session(c.id, "x");
    let stopped = false;
    const quiet = w.app.runs!.quiet.bind(w.app.runs!);
    w.app.runs!.quiet = async (id: string) => stopped && (await quiet(id));
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    await w.app.purge!.idle();
    expect(calls).toEqual([]);
    expect(w.app.purge!.pendingFor(c.id)).toBe(2); // the session and the folder
    stopped = true;
    for (let i = 0; i < 300 && w.app.purge!.pendingFor(c.id) > 0; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([rt.id]);
  });

  it("crash before a session's row was saved: the start-up reconciliation finds its state and forgets it", async () => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-delete-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, "agentlee.db"));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    const a = await world({ dataDir, db });
    const c = a.app.conversations!.create(a.f.users.owner.id);
    const kept = a.session(c.id, "KEPT");
    // What ClaudeAdapter.start writes first — our note with the conversation's context — and then the process died:
    // no row names it.
    const lost = crypto.randomUUID();
    const marker = tag("LOST-CONTEXT");
    const meta = path.join(dataDir, "runtimes", "conn-1", `${a.f.users.owner.id}-meta`, `${lost}.json`);
    fs.writeFileSync(meta, JSON.stringify({ systemPrompt: marker, costUsd: 0 }));
    await a.app.close();
    const runtimes = new RuntimeRegistry();
    const fake = new FakeRuntime();
    const claude = new ClaudeAdapter({ connection: () => undefined });
    fake.forget = (id: string, dir?: string) => claude.forget(id, dir!);
    (fake as { storedSessions?: (dir: string) => string[] }).storedSessions = (dir) =>
      claude.storedSessions(dir);
    runtimes.register(fake);
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes,
    });
    cleanups.push(() => app.close());
    await app.ready();
    const b = { app };
    await b.app.purge!.idle();
    expect(fs.existsSync(meta)).toBe(false);
    expect(filesWith(dataDir, marker)).toEqual([]);
    // The session a conversation owns stays.
    expect(fs.existsSync(kept.file)).toBe(true);
    expect(fs.existsSync(kept.meta)).toBe(true);
    expect(b.app.purge!.pendingFor()).toBe(0);
  });

  it("an ephemeral session (#290) keeps no record but our note: the reconciliation finds it by that and forgets it", async () => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-delete-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, "agentlee.db"));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    const a = await world({ dataDir, db });
    const userId = a.f.users.owner.id;
    await a.app.close();
    // A one-off session as the adapter opens it — and the server died before its deletion job was written.
    const dir = path.join(dataDir, "runtimes", "conn-1", userId);
    const claude = new ClaudeAdapter({
      connection: () => ({ id: "conn-1", dir, auth: { kind: "api_key", apiKey: "sk-ant-api03-TESTKEY" } }),
    });
    const marker = tag("ONE-OFF-CONTEXT");
    const session = await claude.start({
      conversationId: "",
      userId,
      history: [],
      systemPrompt: marker,
      model: "claude-haiku-5-5",
      tools: [],
      ephemeral: true,
    });
    await session.close();
    expect(filesWith(dataDir, marker)).toEqual([
      path.join("runtimes", "conn-1", `${userId}-meta`, `${session.externalSessionId}.json`),
    ]);
    expect(claude.storedSessions(dir)).toEqual([session.externalSessionId]);
    // The next start: found by its note, forgotten without an error, no job left.
    const runtimes = new RuntimeRegistry();
    runtimes.register(claude);
    const b = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes,
    });
    cleanups.push(() => b.close());
    await b.ready();
    await b.purge!.idle();
    expect(claude.storedSessions(dir)).toEqual([]);
    expect(filesWith(dataDir, marker)).toEqual([]);
    expect(b.purge!.pendingFor()).toBe(0);
  });

  it("the same for Codex (#290): found by its note, and 'no such thread' is done", async () => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-delete-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, "agentlee.db"));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    const a = await world({ dataDir, db });
    const userId = a.f.users.owner.id;
    await a.app.close();
    const dir = path.join(dataDir, "runtimes", "conn-x", userId);
    const log = newLog();
    const codex = new CodexAdapter({
      connection: () => ({ id: "conn-x", dir, auth: { kind: "api_key", apiKey: "sk-test-not-real" } }),
      spawn: replaySpawn({}, log),
      bundledCatalog: async () => ({ models: CODEX_MODELS.map((m) => ({ slug: m.id })) }),
      executable: "/nonexistent/codex",
    });
    const marker = tag("ONE-OFF-CONTEXT");
    const session = await codex.start({
      conversationId: "",
      userId,
      history: [],
      systemPrompt: marker,
      model: CODEX_MODELS[0]!.id,
      tools: [],
      ephemeral: true,
    });
    await session.close();
    // The replayed app-server writes a record for every thread; the real one writes none for this one
    // (`codex-records.test.ts`). Without it, only our note is left.
    fs.rmSync(path.join(dir, "codex-home", "sessions"), { recursive: true });
    expect(filesWith(dataDir, marker)).toEqual([
      path.join("runtimes", "conn-x", `${userId}-meta`, `${session.externalSessionId}.json`),
    ]);
    expect(codex.storedSessions(dir)).toEqual([session.externalSessionId]);
    const runtimes = new RuntimeRegistry();
    runtimes.register(codex);
    const b = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes,
    });
    cleanups.push(() => b.close());
    await b.ready();
    await b.purge!.idle();
    expect(log.requests.filter((r) => r.method === "thread/delete").map((r) => r.params)).toEqual([
      { threadId: session.externalSessionId },
    ]);
    expect(codex.storedSessions(dir)).toEqual([]);
    expect(filesWith(dataDir, marker)).toEqual([]);
    expect(b.purge!.pendingFor()).toBe(0);
  });

  it("reconciliation: an unreadable folder skips only itself; the pass is marked incomplete and retried until whole", async () => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-delete-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, "agentlee.db"));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    const a = await world({ dataDir, db });
    const owner = a.f.users.owner.id;
    await a.app.close();
    // Two connections, each with a note no row owns; the first one's transcripts folder cannot be read.
    const plant = (conn: string) => {
      const dir = path.join(dataDir, "runtimes", conn, owner);
      fs.mkdirSync(path.join(dir, "config", "projects", "-w"), { recursive: true });
      fs.mkdirSync(`${dir}-meta`, { recursive: true });
      const id = crypto.randomUUID();
      fs.writeFileSync(
        path.join(`${dir}-meta`, `${id}.json`),
        JSON.stringify({ systemPrompt: "x", costUsd: 0 }),
      );
      return { dir, meta: path.join(`${dir}-meta`, `${id}.json`) };
    };
    const first = plant("conn-a");
    const second = plant("conn-b");
    const locked = path.join(first.dir, "config", "projects");
    fs.chmodSync(locked, 0o000);
    cleanups.push(() => {
      if (fs.existsSync(locked)) fs.chmodSync(locked, 0o700);
    });
    const runtimes = new RuntimeRegistry();
    const fake = new FakeRuntime();
    const claude = new ClaudeAdapter({ connection: () => undefined });
    fake.forget = (id: string, dir?: string, o?: { stillOrphan?: () => boolean }) =>
      claude.forget(id, dir!, o);
    (fake as { storedSessions?: (dir: string) => string[] }).storedSessions = (dir) =>
      claude.storedSessions(dir);
    runtimes.register(fake);
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes,
      purge: { retryMs: 30, maxRetryMs: 60 },
    });
    cleanups.push(() => app.close());
    await app.ready();
    await app.purge!.idle();
    // The readable one is done; the other waits, and the pass says it is incomplete.
    expect(fs.existsSync(second.meta)).toBe(false);
    expect(fs.existsSync(first.meta)).toBe(true);
    expect(readKey(db.$client, RECONCILE_PENDING_KEY)).toBe("1");
    // A session this process starts meanwhile is never taken for an orphan by a later pass.
    const live = crypto.randomUUID();
    noteStarted(live);
    const liveMeta = path.join(`${second.dir}-meta`, `${live}.json`);
    fs.writeFileSync(liveMeta, "{}");
    fs.chmodSync(locked, 0o700);
    for (let i = 0; i < 300 && readKey(db.$client, RECONCILE_PENDING_KEY); i++)
      await new Promise((r) => setTimeout(r, 10));
    await app.purge!.idle();
    expect(readKey(db.$client, RECONCILE_PENDING_KEY)).toBeUndefined();
    expect(fs.existsSync(first.meta)).toBe(false);
    expect(fs.existsSync(liveMeta)).toBe(true);
  });

  it("a job whose backoff cannot be written is held in memory: no tight loop on a failing database", async () => {
    let failing = true;
    let calls = 0;
    const w = await world({
      forget: async () => {
        calls++;
        if (failing) {
          w.db.$client.pragma("query_only = ON"); // the outcome cannot be written either
          throw new Error("busy");
        }
      },
    });
    const c = w.app.conversations!.create(w.f.users.owner.id);
    w.session(c.id, "x");
    w.app.purge!.close(); // started by hand below, after the delete
    expect((await w.owner.send("DELETE", `/api/conversations/${c.id}`)).statusCode).toBe(200);
    const purge = new ConversationPurge(w.db, new ConversationStore(w.db), {
      dataDir: w.dataDir,
      runtimes: w.app.runs!["registry"] as RuntimeRegistry,
      retryMs: 50,
      maxRetryMs: 100,
    });
    cleanups.push(() => purge.close());
    purge.resume();
    await new Promise((r) => setTimeout(r, 300));
    // About one try per backoff (50, 100, 100 ms) — not hundreds.
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(6);
    failing = false;
    w.db.$client.pragma("query_only = OFF");
    for (let i = 0; i < 100 && purge.pendingFor() > 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(purge.pendingFor()).toBe(0);
  });

  it("20 held jobs never keep a due 21st one from running, and nothing spins meanwhile (#54 r3)", async () => {
    const w = await world();
    const sql = w.db.$client;
    const held = Array.from({ length: 20 }, () => crypto.randomUUID());
    const last = crypto.randomUUID();
    const t = Date.now();
    held.forEach((s, i) =>
      sql
        .prepare(
          `INSERT INTO deletion_jobs (id, kind, conversation_id, user_id, runtime, connection_id, external_session_id,
             attempts, next_at, created_at) VALUES (?, 'runtime_session', '', 'u', 'claude-code', 'c', ?, 0, ?, ?)`,
        )
        .run(crypto.randomUUID(), s, t, t - 1000 + i),
    );
    sql
      .prepare(
        `INSERT INTO deletion_jobs (id, kind, conversation_id, user_id, runtime, connection_id, external_session_id,
           attempts, next_at, created_at) VALUES (?, 'runtime_session', '', 'u', 'claude-code', 'c', ?, 0, ?, ?)`,
      )
      .run(crypto.randomUUID(), last, t, t);
    // The first 20 fail with a database that refuses the write; the 21st succeeds once it is its turn.
    let calls = 0;
    let lastDone = false;
    w.app.purge!.close();
    const runtimes = new RuntimeRegistry();
    const fake = new FakeRuntime();
    fake.forget = async (id: string) => {
      calls++;
      if (id === last) {
        sql.pragma("query_only = OFF");
        lastDone = true;
        return;
      }
      sql.pragma("query_only = ON");
      throw new Error("busy");
    };
    runtimes.register(fake);
    fs.mkdirSync(path.join(w.dataDir, "runtimes", "c", "u"), { recursive: true });
    const purge = new ConversationPurge(w.db, new ConversationStore(w.db), {
      dataDir: w.dataDir,
      runtimes,
      retryMs: 5000,
      maxRetryMs: 5000,
    });
    cleanups.push(() => purge.close());
    cleanups.push(() => void sql.pragma("query_only = OFF"));
    let rounds = 0;
    const work = (purge as unknown as { work: () => Promise<void> }).work.bind(purge);
    (purge as unknown as { work: () => Promise<void> }).work = () => {
      rounds++;
      return work();
    };
    purge.resume();
    for (let i = 0; i < 100 && !lastDone; i++) await new Promise((r) => setTimeout(r, 5));
    await new Promise((r) => setTimeout(r, 100));
    expect(lastDone).toBe(true);
    expect(calls).toBe(21); // each held one tried once — none again within its 5 s hold
    expect(rounds).toBeLessThanOrEqual(25); // one round per hold, then quiet: no spinning
    expect(
      sql.prepare("SELECT count(*) AS n FROM deletion_jobs WHERE external_session_id = ?").get(last),
    ).toEqual({
      n: 0,
    });
  });

  it("a reconciliation job for a session a row owns by the time it runs is dropped: nothing is removed (#54 r4)", async () => {
    const w = await world();
    const c = w.app.conversations!.create(w.f.users.owner.id);
    const owned = w.session(c.id, "OWNED"); // its row exists (saved after the reconciliation saw its files)
    w.db.$client
      .prepare(
        `INSERT INTO deletion_jobs (id, kind, conversation_id, user_id, runtime, connection_id, external_session_id,
           attempts, next_at, created_at) VALUES (?, 'runtime_session', '', ?, 'claude-code', 'conn-1', ?, 0, 0, 0)`,
      )
      .run(crypto.randomUUID(), w.f.users.owner.id, owned.id);
    w.app.purge!.resume();
    await w.app.purge!.idle();
    expect(w.app.purge!.pendingFor()).toBe(0);
    expect(fs.existsSync(owned.file)).toBe(true);
    expect(fs.existsSync(owned.meta)).toBe(true);
  });

  describe("a reconciliation job and a conversation's own job for the same Codex thread (#54 r5)", () => {
    /** A real CodexAdapter on the replayed app-server, in `runtimes/conn-x/<owner>`, and a purge of its own. */
    async function codexWorld() {
      const w = await world();
      w.app.purge!.close();
      const owner = w.f.users.owner.id;
      const dir = path.join(w.dataDir, "runtimes", "conn-x", owner);
      const log = newLog();
      const codex = new CodexAdapter({
        connection: () => ({ id: "conn-x", dir, auth: { kind: "api_key", apiKey: "sk-test-not-real" } }),
        spawn: replaySpawn({}, log),
        bundledCatalog: async () => ({ models: CODEX_MODELS.map((m) => ({ slug: m.id })) }),
        executable: "/nonexistent/codex",
      });
      const runtimes = new RuntimeRegistry();
      runtimes.register(codex);
      // The conversation's runs are quiet only once the session's process has exited.
      let live: { exited?: () => Promise<void> } | undefined;
      let exitedNow = true;
      const store = new ConversationStore(w.db);
      const purge = new ConversationPurge(w.db, store, {
        dataDir: w.dataDir,
        runtimes,
        runs: { quiet: async () => exitedNow },
        retryMs: 20,
        maxRetryMs: 40,
      });
      cleanups.push(() => purge.close());
      const ctx = (conversationId: string) => ({
        conversationId,
        userId: owner,
        connectionId: "conn-x",
        history: [{ role: "user" as const, parts: [{ type: "text" as const, text: "PRIOR-CONTEXT-r5" }] }],
        systemPrompt: "You are Agent Lee.",
        model: CODEX_MODELS[0]!.id,
        tools: [],
      });
      const reconcileJob = (id: string) =>
        w.db.$client
          .prepare(
            `INSERT INTO deletion_jobs (id, kind, conversation_id, user_id, runtime, connection_id,
               external_session_id, attempts, next_at, created_at)
             VALUES (?, 'runtime_session', '', ?, 'codex', 'conn-x', ?, 0, ?, ?)`,
          )
          .run(crypto.randomUUID(), owner, id, Date.now() + 60_000, Date.now());
      const saveRow = (conversationId: string, id: string) =>
        w.db.$client
          .prepare(
            `INSERT INTO runtime_sessions (id, conversation_id, runtime, connection_id, external_session_id,
               conversation_revision) VALUES (?, ?, 'codex', 'conn-x', ?, 0)`,
          )
          .run(crypto.randomUUID(), conversationId, id);
      const files = (id: string) => [
        ...fs
          .readdirSync(path.join(dir, "codex-home"), { recursive: true })
          .map(String)
          .filter((n) => n.includes(id)),
        ...(fs.existsSync(path.join(`${dir}-meta`, `${id}.json`)) ? ["meta"] : []),
      ];
      const deletes = () => log.requests.filter((r) => r.method === "thread/delete").length;
      return {
        w,
        owner,
        codex,
        purge,
        store,
        ctx,
        reconcileJob,
        saveRow,
        files,
        deletes,
        setLive: (s: typeof live) => {
          live = s;
          exitedNow = !s;
        },
        exitLive: async () => {
          await live?.exited?.();
          exitedNow = true;
        },
      };
    }

    it("saved, closed, resumed, then its conversation deleted: the job becomes the conversation's — forgotten once the process exited, one thread/delete", async () => {
      const x = await codexWorld();
      const c = x.store.create(x.owner);
      const s = await x.codex.start(x.ctx(c.id));
      x.reconcileJob(s.externalSessionId); // seen by a reconciliation while it opened
      x.saveRow(c.id, s.externalSessionId);
      await s.close();
      const resumed = await x.codex.resume(s.externalSessionId, x.ctx(c.id));
      x.setLive(resumed);
      x.store.delete(c.id); // its runs dropped: the resumed process is being stopped
      const jobs = x.w.db.$client
        .prepare("SELECT conversation_id AS c FROM deletion_jobs WHERE external_session_id = ?")
        .all(s.externalSessionId);
      expect(jobs).toEqual([{ c: c.id }]); // one job, the conversation's (no longer a possible orphan)
      await new Promise((r) => setTimeout(r, 120)); // retried meanwhile: the process still runs
      expect(x.deletes()).toBe(0);
      expect(x.files(s.externalSessionId).length).toBeGreaterThan(0);
      await resumed.close();
      await x.exitLive();
      for (let i = 0; i < 300 && x.purge.pendingFor() > 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(x.purge.pendingFor()).toBe(0);
      expect(x.deletes()).toBe(1);
      expect(x.files(s.externalSessionId)).toEqual([]);
    });

    it("a reconciliation job for a live session with no row is kept and retried — not dropped — until it is an orphan", async () => {
      const x = await codexWorld();
      const s = await x.codex.start(x.ctx("c-none"));
      x.w.db.$client.prepare("UPDATE deletion_jobs SET next_at = 0").run();
      x.reconcileJob(s.externalSessionId);
      x.w.db.$client.prepare("UPDATE deletion_jobs SET next_at = 0").run();
      x.purge.resume();
      await new Promise((r) => setTimeout(r, 120));
      expect(x.purge.pendingFor()).toBe(1); // live: not now
      expect(x.deletes()).toBe(0);
      expect(x.files(s.externalSessionId).length).toBeGreaterThan(0);
      await s.close();
      await s.exited!();
      for (let i = 0; i < 300 && x.purge.pendingFor() > 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(x.purge.pendingFor()).toBe(0);
      expect(x.deletes()).toBe(1);
      expect(x.files(s.externalSessionId)).toEqual([]);
    });
  });
});

describe("runtime sessions past 48 hours (#470)", () => {
  const H48 = 48 * 60 * 60_000;
  const TICK = 10 * 60_000;
  /** The server's intervals, moved by hand (`vi.advanceTimersByTime`); everything else runs in real time. */
  const handIntervals = () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => vi.useRealTimers());
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 500 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(done()).toBe(true);
  };
  const rows = (db: Db) =>
    (
      db.$client.prepare("SELECT external_session_id AS id FROM runtime_sessions").all() as { id: string }[]
    ).map((r) => r.id);
  /** When the session (or, without an id, every one) was started. */
  const startedAt = (db: Db, at: number, id?: string) =>
    db.$client
      .prepare("UPDATE runtime_sessions SET created_at = ? WHERE ? IS NULL OR external_session_id = ?")
      .run(at, id ?? null, id ?? null);
  type Planted = { id: string; file: string; meta: string };
  const there = (s: Planted) => [s.file, s.meta].filter((f) => fs.existsSync(f)).length;
  const conversation = (w: World) => w.app.conversations!.create(w.f.users.owner.id).id;
  /** What a conversation keeps besides its sessions, row for row. */
  const kept = (db: Db, id: string) =>
    ["messages", "files", "sources", "citations", "usage_records", "runs"].map((t) => ({
      t,
      rows: db.$client.prepare(`SELECT * FROM ${t} WHERE conversation_id = ? ORDER BY id`).all(id),
    }));
  /** A server started on what an earlier one left (its runtime keeps Claude's layout, like `world`'s). */
  const restart = async (dataDir: string, db: Db, extra: Partial<BuildOptions> = {}) => {
    const runtimes = new RuntimeRegistry();
    const fake = new FakeRuntime();
    const claude = new ClaudeAdapter({ connection: () => undefined });
    fake.forget = (id: string, dir?: string) => claude.forget(id, dir!);
    runtimes.register(fake);
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes,
      ...extra,
    });
    cleanups.push(() => app.close());
    await app.ready();
    return app;
  };
  const folder = (file: string) => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-retire-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, file));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    return { dataDir, db };
  };

  it("the timer alone clears them, the oldest first and 20 a time; everything else stays as it was", async () => {
    handIntervals();
    const T0 = Date.now();
    let clock = T0;
    const w = await world({
      script: { script: () => [{ text: "답" }, { usage: { inputTokens: 10, outputTokens: 5 } }] },
      extra: { purge: { retryMs: 20, maxRetryMs: 40, now: () => clock } },
    });
    const c = conversation(w);
    const file = await w.upload(c, "본문");
    const { run } = await w.say(c, "첫 질문", [file]);
    w.cite(c, run.id, "https://example.com/a", "근거 문장입니다. 근거 문장입니다. 근거 문장입니다.");
    const other = conversation(w);
    await w.say(other, "다른 대화");
    await w.app.fileExtracts!.idle();
    // Planted in the reverse of their age, so the order they were written in is not the order they go in.
    const olds = Array.from({ length: 21 }, (_, i) => w.session(c, `old ${i}`));
    olds.forEach((s, i) => startedAt(w.db, T0 - H48 - 1000 * (i + 1), s.id));
    // One minute left at the first tick (T0 + 10 min), so over at the second; one minute left at the second.
    const [first, second] = [w.session(c, "first"), w.session(other, "second")];
    startedAt(w.db, T0 + TICK - H48 + 60_000, first.id);
    startedAt(w.db, T0 + 2 * TICK - H48 + 60_000, second.id);
    const before = [kept(w.db, c), kept(w.db, other)];
    for (const t of before[0]!) expect(t.rows.length, t.t).toBeGreaterThan(0);

    clock = T0 + TICK;
    vi.advanceTimersByTime(TICK);
    await until(() => olds.slice(1).every((s) => there(s) === 0) && w.app.purge!.pendingFor() === 0);
    expect([olds[0]!, first, second].map(there)).toEqual([2, 2, 2]); // the youngest of the 21, and those inside it
    expect(rows(w.db)).toEqual(expect.arrayContaining([olds[0]!.id, first.id, second.id]));

    clock = T0 + 2 * TICK;
    vi.advanceTimersByTime(TICK);
    await until(() => there(olds[0]!) + there(first) === 0 && w.app.purge!.pendingFor() === 0);
    expect(there(second)).toBe(2);
    expect(rows(w.db)).toContain(second.id);
    expect([kept(w.db, c), kept(w.db, other)]).toEqual(before);
    expect((await w.say(c, "다음 질문")).run.id).not.toBe(run.id);
  });

  it("a server clears them as it starts — never on another folder's database", async () => {
    handIntervals();
    for (const [file, left] of [
      ["agentlee.db", 0],
      ["other.db", 2],
    ] as const) {
      const { dataDir, db } = folder(file);
      const a = await world({ dataDir, db });
      const s = a.session(conversation(a), "x");
      startedAt(db, Date.now() - H48);
      await a.app.close();
      expect(there(s)).toBe(2);
      const b = await restart(dataDir, db);
      await b.purge!.idle();
      if (left) vi.advanceTimersByTime(TICK);
      await b.purge!.idle();
      expect([there(s), rows(db).length, b.purge!.pendingFor()], file).toEqual([left, left / 2, 0]);
    }
  });

  const masterKey = crypto.randomBytes(32); // the same after the database is opened again
  /** A folder a server ran on, with a session past its limit; the server and the database are closed. */
  const stopped = async (before?: (w: World) => Promise<void>) => {
    const { dataDir, db } = folder(DB_FILE);
    const a = await world({ dataDir, db, extra: { masterKey } });
    const s = a.session(conversation(a), "x");
    startedAt(db, Date.now() - H48);
    await before?.(a);
    await a.app.close();
    db.$client.close();
    return { dataDir, s };
  };
  /** A server started on `dataDir` with the database opened at `file`: what is left of the session in the folder. */
  const leftAfter = async (dataDir: string, from: { dataDir: string; s: Planted }, file?: string) => {
    const db = openDb(file ?? path.join(dataDir, DB_FILE));
    cleanups.push(() => db.$client.close());
    const at = (f: string) => path.join(dataDir, path.relative(from.dataDir, f));
    const s = { ...from.s, file: at(from.s.file), meta: at(from.s.meta) };
    expect(there(s)).toBe(2);
    const app = await restart(dataDir, db, { masterKey });
    await app.purge!.idle();
    return [there(s), rows(db).length];
  };

  it("a folder that was moved, is reached through a link, or was restored from a backup still has its own database", async () => {
    const moved = await stopped();
    const to = `${moved.dataDir}-moved`;
    cleanups.push(() => fs.rmSync(to, { recursive: true, force: true }));
    fs.renameSync(moved.dataDir, to);
    expect(await leftAfter(to, moved), "moved").toEqual([0, 0]);

    const linked = await stopped();
    const alias = `${linked.dataDir}-alias`;
    cleanups.push(() => fs.rmSync(alias, { force: true }));
    fs.symlinkSync(linked.dataDir, alias);
    // As the server does: DATA_DIR is the link, the database is opened on the folder's real path (`openServerStorage`).
    const real = path.join(linked.dataDir, DB_FILE);
    expect(await leftAfter(alias, linked, real), "linked folder").toEqual([0, 0]);

    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-retire-"));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const [backupDir, target] = [path.join(root, "backups"), path.join(root, "data")];
    const saved = await stopped(async (w) => {
      const lock = w.app.fileWrites;
      const o = { sqlite: w.db.$client, dataDir: w.dataDir, backupDir, masterKey, lock, now: Date.now };
      restoreBackup({ backup: path.join(backupDir, (await createBackup(o)).id), target, key: masterKey });
    });
    // A backup holds no runtime folder; the rows are there.
    fs.cpSync(path.join(saved.dataDir, "runtimes"), path.join(target, "runtimes"), { recursive: true });
    expect(await leftAfter(target, saved), "restored").toEqual([0, 0]);
  });

  it("its database file spelled in another case is still its own (a file system that ignores case)", async (ctx) => {
    const from = await stopped();
    if (!caseInsensitive(from.dataDir)) return ctx.skip();
    const db = path.join(from.dataDir, DB_FILE);
    fs.renameSync(db, path.join(from.dataDir, "AgentLee.db"));
    expect(fs.readdirSync(from.dataDir)).toContain("AgentLee.db");
    expect(await leftAfter(from.dataDir, from)).toEqual([0, 0]);
  });

  it("another folder's database is not this one's, even as a hard link under its name here", async () => {
    const from = await stopped();
    const second = `${from.dataDir}-second`;
    cleanups.push(() => fs.rmSync(second, { recursive: true, force: true }));
    fs.cpSync(path.join(from.dataDir, "runtimes"), path.join(second, "runtimes"), { recursive: true });
    fs.linkSync(path.join(from.dataDir, DB_FILE), path.join(second, DB_FILE));
    expect(await leftAfter(second, from, path.join(from.dataDir, DB_FILE))).toEqual([2, 1]);
  });

  it("at one instant a session is either resumed or cleared: the limit itself is over", async () => {
    const t = Date.now();
    const now = () => t;
    const w = await world({ extra: { purge: { now }, runs: { flushMs: 0, now } } });
    const c = conversation(w);
    await w.say(c, "1");
    startedAt(w.db, t - H48 + 1);
    expect(w.app.purge!.retire()).toBe(0);
    await w.say(c, "2");
    expect([w.fake.opened, w.fake.resumed]).toEqual([2, 1]);
    const [old] = rows(w.db);
    startedAt(w.db, t - H48);
    await w.say(c, "3"); // the limit alone: nothing has cleared it yet
    expect([w.fake.opened, w.fake.resumed]).toEqual([3, 1]);
    startedAt(
      w.db,
      t - H48 + 1,
      rows(w.db).find((id) => id !== old),
    );
    expect(w.app.purge!.retire()).toBe(1);
    expect(rows(w.db)).not.toContain(old);
    // Nothing handed over: the jobs are not even looked at.
    const schedule = vi.spyOn(w.app.purge! as unknown as { schedule: () => void }, "schedule");
    expect(w.app.purge!.retire()).toBe(0);
    expect(schedule).not.toHaveBeenCalled();
  });

  it("an answer going on ends as usual on its own session; its records go after it, and its cost counts once", async () => {
    const { dataDir, db } = folder("agentlee.db");
    const log: ReplayLog = { options: [], prompts: [], interrupts: 0, closes: 0 };
    // What the CLI reports: the session's cost so far (the last question starts a new session, from 0).
    const costs = { q1: 1, q2: 1.25, q3: 1.5, q4: 0.5 };
    const replay = replayQuery(
      Object.fromEntries(
        Object.entries(costs).map(([q, total]) => [
          q,
          sdk
            .answer("s", `답 ${q}`)
            .map((m) => (m.type === "result" ? ({ ...m, total_cost_usd: total } as typeof m) : m)),
        ]),
      ),
      log,
      1,
    );
    let hold: Promise<void> | undefined; // after its first message, the answer waits for this
    const runtimes = new RuntimeRegistry();
    runtimes.register(
      new ClaudeAdapter({
        connection: (r) => ({
          id: r.connectionId!,
          dir: path.join(dataDir, "runtimes", r.connectionId!, r.userId),
          auth: { kind: "api_key", apiKey: CLAUDE_KEY },
        }),
        query: ((p: Parameters<typeof replay>[0]) => {
          const q = replay(p);
          const next = q.next.bind(q);
          let n = 0;
          q.next = async () => {
            if (n++) await hold;
            return next();
          };
          return q;
        }) as typeof replay,
      }),
    );
    const w = await world({ dataDir, db, extra: { runtimes } });
    const conn = w.app.connections!.store.create({
      runtime: "claude-code",
      authType: "api_key",
      scope: "personal",
      owner: w.f.users.owner,
      createdBy: w.f.users.owner.id,
      secret: CLAUDE_KEY,
    });
    w.app.connections!.store.setTestResult(conn.id, "passed", "ok", 1);
    const c = conversation(w);
    const ask = async (text: string, during?: () => void) => {
      let release!: () => void;
      hold = during && new Promise<void>((r) => (release = r));
      const res = await w.owner.send("POST", `/api/conversations/${c}/messages`, { text });
      expect(res.statusCode, res.body).toBe(201);
      const { run } = res.json<{ run: Run }>();
      if (during) {
        await until(() => log.prompts.includes(text));
        during();
        await new Promise((r) => setTimeout(r, 100)); // the job had its chance
        expect(there(session())).toBe(2);
        expect((await w.owner.get(`/api/runs/${run.id}`)).json<Run>().endedAt).toBeNull();
        release();
      }
      expect((await w.waitRun(run.id)).status).toBe("done");
      return (
        db.$client.prepare("SELECT cost_usd AS usd FROM usage_records WHERE run_id = ?").all(run.id) as {
          usd: number;
        }[]
      ).map((r) => r.usd);
    };
    const session = (): Planted => {
      const id = log.options[0]!.sessionId!;
      const dir = path.join(dataDir, "runtimes", conn.id, w.f.users.owner.id);
      return {
        id,
        file: path.join(dir, "config", "projects", "replay", `${id}.jsonl`),
        meta: path.join(`${dir}-meta`, `${id}.json`),
      };
    };
    expect(await ask("q1")).toEqual([1]);
    // Inside its limit: clearing takes nothing, the session goes on and only what the answer added is counted.
    expect(await ask("q2", () => expect(w.app.purge!.retire()).toBe(0))).toEqual([0.25]);
    // Its limit passes while it answers: the row goes at once, the records only after the answer.
    const cleared = () => {
      startedAt(db, Date.now() - H48);
      expect(w.app.purge!.retire()).toBe(1);
      expect(rows(db)).toEqual([]);
    };
    expect(await ask("q3", cleared)).toEqual([0.25]);
    await until(() => there(session()) === 0 && w.app.purge!.pendingFor() === 0);
    expect(await ask("q4")).toEqual([0.5]);
    expect(log.options.map((o) => o.resume ?? "new")).toEqual(["new", session().id, session().id, "new"]);
    const answers = w.app.conversations!.messages(c, { limit: 100 }).filter((m) => m.role === "assistant");
    expect(answers.map((m) => [m.status, JSON.stringify(m.parts).includes("답 q")])).toEqual(
      Array(4).fill(["complete", true]),
    );
  });

  it("the records wait for the process itself, not only for the answer's end", async () => {
    const w = await world();
    const c = conversation(w);
    let exit!: () => void;
    const exited = new Promise<void>((r) => (exit = r));
    const start = w.fake.start.bind(w.fake);
    w.fake.start = async (ctx) => Object.assign(await start(ctx), { exited: () => exited });
    const s = w.session(c, "x");
    await w.say(c, "질문"); // answered; its process has not exited
    startedAt(w.db, Date.now() - H48);
    expect(w.app.purge!.retire()).toBe(2);
    expect(rows(w.db)).toEqual([]);
    await new Promise((r) => setTimeout(r, 100));
    expect([there(s), w.app.purge!.pendingFor(c)]).toEqual([2, 2]);
    exit();
    await until(() => there(s) === 0 && w.app.purge!.pendingFor() === 0);
  });

  /** A Codex conversation (recorded app-server) with one question answered, its process gone. */
  const codexConversation = async () => {
    const { dataDir, db } = folder("agentlee.db");
    const log = newLog();
    const replay: NonNullable<Parameters<typeof replaySpawn>[2]> = { delayMs: 1 };
    const play = replaySpawn({ q1: cx.answer("답"), q2: cx.answer("답"), q3: cx.answer("답") }, log, replay);
    const uncreated = { next: false };
    const running = new Set<number>(); // by the order they started in
    const runtimes = new RuntimeRegistry();
    runtimes.register(
      new CodexAdapter({
        connection: (r) => ({
          id: r.connectionId!,
          dir: path.join(dataDir, "runtimes", r.connectionId!, r.userId),
          auth: { kind: "api_key", apiKey: CODEX_KEY },
        }),
        spawn: (o) => {
          if (uncreated.next) return neverCreated();
          const child = play(o);
          const n = log.spawns.length;
          running.add(n);
          child.once("exit", () => running.delete(n));
          return child;
        },
        bundledCatalog: async () => ({ models: CODEX_MODELS.map((m) => ({ slug: m.id })) }),
        executable: "/nonexistent/codex",
        requestTimeoutMs: 1000,
      }),
    );
    const w = await world({ dataDir, db, extra: { runtimes } });
    const conn = w.app.connections!.store.create({
      runtime: "codex",
      authType: "api_key",
      scope: "personal",
      owner: w.f.users.owner,
      createdBy: w.f.users.owner.id,
      secret: CODEX_KEY,
    });
    w.app.connections!.store.setTestResult(conn.id, "passed", "ok", 1);
    const c = conversation(w);
    const chip = await w.owner.send("PUT", `/api/conversations/${c}/settings`, { runtime: "codex" });
    expect(chip.statusCode, chip.body).toBe(200);
    expect((await w.waitRun((await w.say(c, "q1")).run.id)).status).toBe("done");
    const [id] = rows(db);
    const left = () =>
      (fs.readdirSync(path.join(dataDir, "runtimes"), { recursive: true }) as string[]).filter((f) =>
        f.includes(id!),
      ).length;
    const deletes = () => log.requests.filter((r) => r.method === "thread/delete").length;
    await until(() => running.size === 0);
    expect(left()).toBe(2);
    const gone = () => until(() => left() === 0 && w.app.purge!.pendingFor() === 0);
    return { w, db, c, log, replay, running, uncreated, left, deletes, gone };
  };

  it("Codex: a resume that failed counts until its process has exited — the records stay, then go", async () => {
    const { w, db, c, log, replay, running, left, deletes, gone } = await codexConversation();
    // The next question resumes it: refused (another thread shows up), and its process takes 3.4 s to go — longer than
    // the failed resume waits for it.
    const other = "01a1c86a-0000-7000-8000-00000000beef";
    replay.atStart = [{ method: "thread/started", params: { thread: { id: other, turns: [] } } }];
    replay.exitDelayMs = 3400;
    expect((await w.waitRun((await w.say(c, "q2")).run.id)).status).toBe("failed");
    replay.atStart = [];
    replay.exitDelayMs = 0;
    const resumed = log.spawns.length;
    expect(running.has(resumed)).toBe(true); // the run is over, its process is not
    startedAt(db, Date.now() - H48);
    expect(w.app.purge!.retire()).toBe(1);
    while (running.has(resumed)) {
      expect([left(), deletes()]).toEqual([2, 0]);
      await new Promise((r) => setTimeout(r, 10));
    }
    await gone();
    expect(deletes()).toBe(1);
  });

  it("Codex: a resume whose process was never created holds nothing up — the records go once the session is over", async () => {
    const { w, db, c, uncreated, left, deletes, gone } = await codexConversation();
    uncreated.next = true;
    expect((await w.waitRun((await w.say(c, "q2")).run.id)).status).toBe("failed");
    uncreated.next = false;
    expect((await w.waitRun((await w.say(c, "q3")).run.id)).status).toBe("done");
    expect([rows(db).length, left()]).toEqual([2, 2]); // answered on a new session; the first is still here
    expect(await w.app.runs!.quiet(c, 1000)).toBe(true);
    startedAt(db, Date.now() - H48);
    expect(w.app.purge!.retire()).toBe(2);
    await gone();
    expect(deletes()).toBe(2);
  });

  it("a resumed session whose model cannot be switched counts the same", async () => {
    const w = await world();
    const c = conversation(w);
    await w.say(c, "1");
    let exit!: () => void;
    const exited = new Promise<void>((r) => (exit = r));
    const resume = w.fake.resume.bind(w.fake);
    w.fake.resume = async (id, ctx) =>
      Object.assign(await resume(id, ctx), {
        setModel: () => Promise.reject(new Error("no")),
        exited: () => exited,
      });
    const other = await w.owner.send("PUT", `/api/conversations/${c}/settings`, { model: "fake-small" });
    expect(other.statusCode, other.body).toBe(200);
    await w.say(c, "2"); // on a new session
    expect([w.fake.opened, w.fake.resumed]).toEqual([3, 1]);
    expect(await w.app.runs!.quiet(c, 100)).toBe(false);
    exit();
    expect(await w.app.runs!.quiet(c, 1000)).toBe(true);
  });

  it("a server just started removes nothing yet: a process of the one before it may still write", async () => {
    const { dataDir, db } = folder("agentlee.db");
    const a = await world({ dataDir, db });
    const [gone, old, open] = [conversation(a), conversation(a), conversation(a)];
    const s = [gone, old, open].map((c) => a.session(c, "x"));
    startedAt(db, Date.now() - H48, s[1]!.id);
    a.app.purge!.close(); // it stops before the deleted conversation's session is forgotten
    expect((await a.owner.send("DELETE", `/api/conversations/${gone}`)).statusCode).toBe(200);
    await a.app.close();
    // A server that holds the data folder (the real one) waits on its own.
    const real = await restart(dataDir, db, { dataLock: { held: () => true } });
    await new Promise((r) => setTimeout(r, 200));
    expect(s.map(there)).toEqual([2, 2, 2]);
    await real.close();
    const t0 = performance.now();
    const b = await restart(dataDir, db, { purge: { startMs: 600 } });
    b.conversations!.delete(open);
    expect(rows(db)).toEqual([]); // the past one handed over, the others deleted — each one a job
    await until(() => s.some((x) => there(x) < 2));
    expect(performance.now() - t0).toBeGreaterThanOrEqual(600);
    await until(() => s.every((x) => there(x) === 0) && b.purge!.pendingFor() === 0);
  });

  it("jobs another folder's database already holds are not run on this folder: they stay", async () => {
    const { dataDir, db } = folder("other.db");
    const a = await world({ dataDir, db });
    const c = conversation(a);
    const s = a.session(c, "x");
    const upload = a.app.files!.pathOf(a.app.files!.get(await a.upload(c, "본문"))!);
    await a.app.close();
    // Copied from this folder's own database, with a job for a session (and a folder) this folder still uses.
    const job = db.$client.prepare(
      `INSERT INTO deletion_jobs (id, kind, conversation_id, user_id, runtime, connection_id, external_session_id,
         attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0)`,
    );
    const owner = a.f.users.owner.id;
    job.run(crypto.randomUUID(), "runtime_session", c, owner, "claude-code", "conn-1", s.id);
    job.run(crypto.randomUUID(), "conversation_files", c, owner, null, null, null);
    const b = await restart(dataDir, db);
    b.purge!.resume();
    await b.purge!.idle();
    await new Promise((r) => setTimeout(r, 100)); // they had their chance
    expect([there(s), fs.existsSync(upload), b.purge!.pendingFor()]).toEqual([2, true, 2]);
  });

  it("nor are those of a database in memory: a folder whose own database still has the session keeps it", async () => {
    const db = createTestDb();
    cleanups.push(() => db.$client.close());
    const a = await world({ db });
    const c = conversation(a);
    const s = a.session(c, "x");
    // Another folder with the same records and a database of its own, where the session is valid.
    const second = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-retire-"));
    cleanups.push(() => fs.rmSync(second, { recursive: true, force: true }));
    fs.cpSync(path.join(a.dataDir, "runtimes"), path.join(second, "runtimes"), { recursive: true });
    db.$client.prepare("VACUUM INTO ?").run(path.join(second, "agentlee.db"));
    const own = openDb(path.join(second, "agentlee.db"));
    cleanups.push(() => own.$client.close());
    const at = (f: string) => path.join(second, path.relative(a.dataDir, f));
    const copy: Planted = { id: s.id, file: at(s.file), meta: at(s.meta) };
    a.app.purge!.close(); // it stops before its jobs are done
    expect((await a.owner.send("DELETE", `/api/conversations/${c}`)).statusCode).toBe(200);
    expect(a.app.purge!.pendingFor()).toBe(2);
    await a.app.close();
    const b = await restart(second, db);
    b.purge!.resume();
    await b.purge!.idle();
    await new Promise((r) => setTimeout(r, 100)); // they had their chance
    expect([there(copy), rows(own), b.purge!.pendingFor()]).toEqual([2, [s.id], 2]);
  });

  it("a hand-over that fails keeps the row and leaves no job, and says so; the next tick does it", async () => {
    handIntervals();
    const lines: string[] = [];
    const w = await world({
      extra: { logStream: new Writable({ write: (l, _e, cb) => (lines.push(String(l)), cb()) }) },
    });
    const s = w.session(conversation(w), "x");
    startedAt(w.db, Date.now() - H48);
    for (const on of ["INSERT ON deletion_jobs", "DELETE ON runtime_sessions"]) {
      w.db.$client.exec(`CREATE TRIGGER no BEFORE ${on} BEGIN SELECT RAISE(ABORT, 'no'); END;`);
      vi.advanceTimersByTime(TICK);
      expect([rows(w.db), w.app.purge!.pendingFor(), there(s)], on).toEqual([[s.id], 0, 2]);
      const said = lines.splice(0).filter((l) => l.includes("conversation.forget_failed"));
      expect(said.map((l) => JSON.parse(l) as object)).toEqual([
        expect.objectContaining({ level: 40, errorCode: "db_error" }),
      ]);
      expect(said[0]).not.toContain(s.id);
      w.db.$client.exec("DROP TRIGGER no");
    }
    vi.advanceTimersByTime(TICK);
    expect(rows(w.db)).toEqual([]);
    await until(() => there(s) === 0 && w.app.purge!.pendingFor() === 0);
  });

  it("records that cannot be removed yet stay a job: tried again, over a deleted conversation and a restart", async () => {
    const { dataDir, db } = folder("agentlee.db");
    let tries = 0;
    const a = await world({
      dataDir,
      db,
      forget: async () => {
        tries++;
        throw new Error("busy");
      },
    });
    const c = conversation(a);
    const s = a.session(c, "x");
    startedAt(db, Date.now() - H48);
    expect(a.app.purge!.retire()).toBe(1);
    await until(() => tries >= 2);
    expect([rows(db), there(s)]).toEqual([[], 2]);
    expect((await a.owner.send("DELETE", `/api/conversations/${c}`)).statusCode).toBe(200);
    await until(() => a.app.purge!.pendingFor() === 1); // its folder is done; the session is not
    await a.app.close();
    expect(there(s)).toBe(2);
    db.$client.prepare("UPDATE deletion_jobs SET next_at = 0").run(); // the backoff has run out
    const b = await restart(dataDir, db);
    await until(() => there(s) === 0 && b.purge!.pendingFor() === 0);
  });
});

describe("the CLI's tool connection logs (#470)", () => {
  const left = (files: string[]) => files.map((f) => fs.existsSync(f));
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(done()).toBe(true);
  };
  /** A data folder with its own database, two conversations with a session each, and the server closed again. */
  const folder = async () => {
    const dataDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "agentlee-logs-"));
    cleanups.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const db = openDb(path.join(dataDir, DB_FILE));
    runMigrations(db);
    cleanups.push(() => db.$client.close());
    const w = await world({ dataDir, db });
    const userId = w.f.users.owner.id;
    const [c, other] = [w.app.conversations!.create(userId).id, w.app.conversations!.create(userId).id];
    const [mine, theirs] = [w.session(c, "MINE"), w.session(other, "THEIRS")];
    await w.app.close();
    return { dataDir, db, dir: path.join(dataDir, "runtimes", "conn-1", userId), c, mine, theirs };
  };
  const start = async (dataDir: string, db: Db, purge: BuildOptions["purge"] = {}) => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new ClaudeAdapter({ connection: () => undefined }));
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
      db,
      logger: false,
      runtimes,
      purge: { retryMs: 20, maxRetryMs: 40, ...purge },
    });
    cleanups.push(() => app.close());
    await app.ready();
    await app.purge!.idle();
    return app;
  };

  it("at the start those of sessions no row has go, only on the folder's own database; a conversation's go with it", async () => {
    const { dataDir, db, dir, c, mine, theirs } = await folder();
    const logs = [mine.id, mine.id, theirs.id, crypto.randomUUID()].map((id) => plantLog(dir, logLine(id)));
    await (await start(dataDir, createTestDb())).close();
    expect(left(logs)).toEqual([true, true, true, true]);
    const app = await start(dataDir, db);
    expect(left(logs)).toEqual([true, true, true, false]);
    app.conversations!.delete(c);
    await app.purge!.idle();
    expect(left([...logs, mine.file, theirs.file])).toEqual([false, false, true, false, false, true]);
    expect(app.purge!.pendingFor()).toBe(0);
  });

  it("logs that cannot be read put off only their folder; readable again, its records and logs are both found", async () => {
    const { dataDir, db, dir } = await folder();
    const lost = path.join(dir, "config", "projects", "-work", `${crypto.randomUUID()}.jsonl`);
    fs.writeFileSync(lost, "x");
    const log = plantLog(dir, logLine(crypto.randomUUID()));
    const elsewhere = plantLog(path.join(dataDir, "runtimes", "conn-2", "u"), logLine(crypto.randomUUID()));
    fs.chmodSync(log, 0o000);
    const app = await start(dataDir, db);
    expect(left([lost, log, elsewhere])).toEqual([true, true, false]);
    expect(readKey(db.$client, RECONCILE_PENDING_KEY)).toBe("1");
    fs.chmodSync(log, 0o600);
    await until(() => !fs.existsSync(lost) && !fs.existsSync(log) && app.purge!.pendingFor() === 0);
    expect(readKey(db.$client, RECONCILE_PENDING_KEY)).toBeUndefined();
  });

  it("a session past 48 hours: they wait for its process, then go with its records", async () => {
    const w = await world();
    const c = w.app.conversations!.create(w.f.users.owner.id).id;
    const exited = Promise.withResolvers<void>();
    const open = w.fake.start.bind(w.fake);
    w.fake.start = async (ctx) => Object.assign(await open(ctx), { exited: () => exited.promise });
    const s = w.session(c, "x");
    const young = w.session(c, "y");
    await w.say(c, "질문"); // answered; its process has not exited
    const dir = path.join(w.dataDir, "runtimes", "conn-1", w.f.users.owner.id);
    const logs = [plantLog(dir, logLine(s.id)), plantLog(dir, logLine(young.id))];
    w.db.$client
      .prepare("UPDATE runtime_sessions SET created_at = 0 WHERE external_session_id = ?")
      .run(s.id);
    expect(w.app.purge!.retire()).toBe(1);
    await new Promise((r) => setTimeout(r, 100)); // the job had its chance
    expect(left([s.file, ...logs])).toEqual([true, true, true]);
    exited.resolve();
    await until(() => w.app.purge!.pendingFor() === 0);
    expect(left([s.file, ...logs])).toEqual([false, false, true]);
  });

  it("a log that cannot be removed: the records are gone, the job stays and takes what is left", async () => {
    const { dataDir, db, dir, c, mine } = await folder();
    const logs = [1, 2, 3].map(() => plantLog(dir, logLine(mine.id)));
    const app = await start(dataDir, db);
    let removed = 0;
    let busy = true;
    const rm = fs.rmSync.bind(fs);
    const spy = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
      if (logs.includes(String(p)) && busy && removed++ > 0) throw new Error("busy");
      rm(p, o);
    });
    cleanups.push(() => spy.mockRestore());
    app.conversations!.delete(c);
    await until(() => removed > 2); // tried again already
    expect(left([mine.file, mine.meta])).toEqual([false, false]);
    expect(left(logs).filter(Boolean)).toHaveLength(2);
    expect(app.purge!.pendingFor(c)).toBe(1);
    busy = false;
    await until(() => app.purge!.pendingFor() === 0);
    expect(left(logs)).toEqual([false, false, false]);
  });
});
