import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_HEADER, CSRF_HEADER, FILE_LIMITS, type UploadedFile } from "@agentlee/shared";
import { buildApp, type BuildOptions } from "../src/app.js";
import { initStorage } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import type { BigUploadLimits } from "../src/files/big-upload.js";
import { BIG_UPLOADS } from "../src/files/big-upload.js";
import { FILE_CODES, receive, type WriteAt } from "../src/files/routes.js";
import { FILE_CODES as LOGGABLE_FILE_CODES } from "../src/observability/policy.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownSecrets, TAIL_MIN } from "../src/secrets/known.js";
import { adts, id3 } from "./helpers/adts.js";
import { createFamily, shareWithShared } from "./helpers/permission-matrix.js";
import { probeEvery } from "./helpers/probe.js";
import {
  acrossTheCut,
  addedRows,
  BIDI_CONTROLS,
  expectMaskedName,
  holdsPart,
  lockWaiters,
  storedName,
  syntheticSecret,
} from "./helpers/stored-name.js";

/**
 * Big audio and video uploads (#376, spec v2 C1–C10): a start, pieces in order, a finish — checked and stored as an
 * upload is. The rules are the same whatever the sizes, so these tests use small ones (`LIMITS`, a few KB — T6: each
 * test well under 20 s); the real sizes (500 MB, 8 MB pieces) are measured in big-upload-size.test.ts.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const PIECE = 4096;
const LIMITS: Partial<BigUploadLimits> = {
  pieceBytes: PIECE,
  smallBytes: 4096,
  bigBytes: 20_000,
  totalBytes: 200_000,
  freeMargin: 1000,
};
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** An M4A of `n` bytes as the content check sees one (`ftyp` at 4), the rest a fixed pattern. */
function m4a(n: number, fill = 7): Buffer {
  const b = Buffer.alloc(n, fill);
  Buffer.from([0, 0, 0, 0x18]).copy(b, 0);
  Buffer.from("ftypM4A ").copy(b, 4);
  return b;
}
const piecesOf = (b: Buffer, size = PIECE) => {
  const out: Buffer[] = [];
  for (let at = 0; at < b.length; at += size) out.push(b.subarray(at, at + size));
  return out;
};

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-big-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function logCapture() {
  const lines: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      for (const l of String(chunk).split("\n").filter(Boolean)) lines.push(JSON.parse(l));
      cb();
    },
  });
  return { lines, stream };
}

type Clock = { t: number };
async function newApp(
  o: {
    file?: boolean;
    dataDir?: string;
    extra?: Partial<BuildOptions>;
    clock?: Clock;
    free?: () => number;
    /** False: the family is already in this data folder's database (a restart). */
    family?: boolean;
    /** Real backups (a file database and a backup folder beside the data folder): `app.backups`. */
    backup?: boolean;
  } = {},
) {
  const dataDir = o.dataDir ?? path.join(tmp(), "data");
  const backupDir = path.join(path.dirname(dataDir), "backups");
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: dataDir,
    MASTER_KEY_PATH: path.join(path.dirname(dataDir), "keys", "master.key"),
    ISOLATION_IN_PROCESS_FOR_TESTS: "1",
    ...(o.backup ? { BACKUP_DIR: backupDir } : {}),
  });
  const storage = o.file || o.backup ? initStorage(config) : undefined;
  const db = storage?.db ?? createTestDb();
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime());
  const log = logCapture();
  const clock = o.clock;
  const app = await buildApp(config, {
    db,
    ...(storage ? { masterKey: storage.masterKey } : {}),
    runtimes,
    logStream: log.stream,
    ...o.extra,
    bigUploads: {
      limits: LIMITS,
      ...(clock ? { now: () => clock.t } : {}),
      freeBytes: o.free ?? (() => Number.MAX_SAFE_INTEGER),
      ...o.extra?.bigUploads,
    },
  });
  await app.ready();
  closers.push(async () => {
    await app.close();
    storage?.db.$client.close();
  });
  const f = o.family === false ? undefined : await createFamily(app);
  return { app, f: f!, dataDir, backupDir, db, log: log.lines };
}

const start = (app: App, cookie: string, conversationId: string, body: Record<string, unknown>) =>
  app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/uploads`,
    headers: { ...WRITE, cookie },
    payload: body,
  });
const put = (
  app: App,
  cookie: string,
  conversationId: string,
  uploadId: string,
  seq: number,
  body: Buffer | Readable,
  o: { sha?: string; headers?: Record<string, string> } = {},
) =>
  app.inject({
    method: "PUT",
    url: `/api/conversations/${conversationId}/uploads/${uploadId}/pieces/${seq}`,
    headers: {
      ...WRITE,
      cookie,
      "content-type": "application/octet-stream",
      ...(o.sha !== undefined
        ? { "x-piece-sha256": o.sha }
        : Buffer.isBuffer(body)
          ? { "x-piece-sha256": sha(body) }
          : {}),
      ...o.headers,
    },
    payload: body,
  });
const finish = (app: App, cookie: string, conversationId: string, uploadId: string, headers = {}) =>
  app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/uploads/${uploadId}/finish`,
    headers: { ...WRITE, cookie, ...headers },
  });
const cancel = (app: App, cookie: string, uploadId: string) =>
  app.inject({ method: "DELETE", url: `/api/uploads/${uploadId}`, headers: { ...WRITE, cookie } });

/** Starts, sends every piece and finishes: the finish's answer. */
async function sendAll(app: App, cookie: string, conversationId: string, file: Buffer, name = "녹음.m4a") {
  const uploadId = crypto.randomUUID();
  const s = await start(app, cookie, conversationId, { uploadId, name, bytes: file.length });
  expect(s.statusCode, s.body).toBe(201);
  for (const [k, p] of piecesOf(file).entries()) {
    const r = await put(app, cookie, conversationId, uploadId, k + 1, p);
    expect(r.statusCode, r.body).toBe(200);
  }
  return { uploadId, answer: await finish(app, cookie, conversationId, uploadId) };
}

const bigFiles = (dataDir: string) => {
  try {
    return fs.readdirSync(path.join(dataDir, "uploads-tmp")).filter((n) => n.endsWith(".big"));
  } catch {
    return [];
  }
};
const uploadedLines = (log: Record<string, unknown>[]) => log.filter((l) => l.msg === "file.uploaded");
/** Pieces being received now (each into a temporary file of its own). */
const partFiles = (dataDir: string) => {
  try {
    return fs.readdirSync(path.join(dataDir, "uploads-tmp")).filter((n) => n.endsWith(".part"));
  } catch {
    return [];
  }
};
/** Bytes in the big uploads' files: a piece is written there in place as it comes (review 3 — no temporary copy). */
const onDisk = (dataDir: string) =>
  bigFiles(dataDir).reduce((n, name) => n + fs.statSync(path.join(dataDir, "uploads-tmp", name)).size, 0);
/** A backup holding the file-write lock until `release` (which resolves once the backup let it go). */
function holdLock(app: App) {
  let free!: () => void;
  const held = new Promise<void>((r) => (free = r));
  const backup = app.fileWrites.exclusive(() => held);
  return {
    release: async () => {
      free();
      await backup;
    },
  };
}
/** A request body that sends `first` now and the rest when told. */
function slowBody(first: Buffer) {
  const body = new Readable({ read() {} });
  body.push(first);
  return {
    body,
    rest: (more: Buffer) => {
      body.push(more);
      body.push(null);
    },
  };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("C1 start, pieces, finish: the stored file is the bytes sent", () => {
  it("three pieces (the last one short): bytes, SHA-256, name, one log line, nothing left in uploads-tmp", async () => {
    const { app, f, dataDir, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    const { uploadId, answer } = await sendAll(app, f.cookies.owner, conv.id, file, "폴더/2시간‮ 녹음.m4a");
    expect(answer.statusCode, answer.body).toBe(201);
    const up = answer.json<UploadedFile>();
    expect(up).toMatchObject({
      conversationId: conv.id,
      uploadId,
      kind: "m4a",
      bytes: 10_000,
      messageId: null,
    });
    // The name as an upload's: the last segment, no bidi override.
    expect(up.name).toBe("2시간 녹음.m4a");
    const row = app.files!.get(up.id)!;
    expect(row.sha256).toBe(sha(file));
    expect(fs.readFileSync(app.files!.pathOf(row)).equals(file)).toBe(true);
    expect(bigFiles(dataDir)).toEqual([]);
    const lines = uploadedLines(log);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      fileCode: "file_ok",
      userId: f.users.owner.id,
      conversationId: conv.id,
    });
    // Fixed codes and ids only: never a name, a size or a piece count.
    for (const key of ["name", "bytes", "size", "pieces", "received"])
      expect(lines[0]).not.toHaveProperty(key);
    expect(JSON.stringify(log)).not.toContain("녹음");
    // Its size nowhere in the file events (the whole log has times and durations that may hold any digits).
    expect(JSON.stringify(log.filter((l) => String(l.msg).startsWith("file.")))).not.toContain("10000");
    // Its text is read like an upload's (audio: no text, said at once).
    await vi.waitFor(async () => {
      const x = await app.inject({
        method: "GET",
        url: `/api/files/${up.id}/extract`,
        headers: { ...LOCAL, cookie: f.cookies.owner },
      });
      expect(x.json<{ extract: { status: string } }>().extract.status).toBe("failed");
    });
  });

  it("the size limit is the kind's: audio exactly at it starts, one byte more is 413; nothing is held", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const ok = await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "a.mp3",
      bytes: 20_000,
    });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json()).toMatchObject({ pieceBytes: PIECE, pieces: 5, received: 0 });
    const over = await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "a.mp3",
      bytes: 20_001,
    });
    expect(over.statusCode).toBe(413);
    expect(over.json()).toEqual({ error: "file_too_large" });
  });

  it("the real limits: 500 MB for audio and video, 50 MB for the rest, 8 MB pieces", () => {
    expect(FILE_LIMITS.bigBytes).toBe(524_288_000);
    expect(FILE_LIMITS.bytes).toBe(52_428_800);
    expect(FILE_LIMITS.pieceBytes).toBe(8 * 1024 * 1024);
    expect(BIG_UPLOADS).toMatchObject({ idleMs: 3_600_000, maxAgeMs: 21_600_000, perUser: 3 });
  });
});

describe("C2(e) refusals: the format, the sizes, the order, the hash, the content", () => {
  it("a start: unsupported 415, another kind over its limit 413, another kind under it 400, empty 400, bad id 400", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const go = (name: string, bytes: number, uploadId: string = crypto.randomUUID()) =>
      start(app, f.cookies.owner, conv.id, { uploadId, name, bytes });
    expect((await go("a.exe", 9000)).json()).toEqual({ error: "file_type_unsupported" });
    expect((await go("a.exe", 9000)).statusCode).toBe(415);
    for (const name of ["a.pdf", "a.txt", "a.png"]) {
      const r = await go(name, 5000);
      expect([r.statusCode, r.json()]).toEqual([413, { error: "file_too_large" }]);
    }
    expect((await go("a.pdf", 3000)).json()).toEqual({ error: "invalid_request" });
    expect((await go("a.m4a", 0)).json()).toEqual({ error: "file_empty" });
    expect((await go("a.m4a", 9000, "NOT-A-UUID")).json()).toEqual({ error: "invalid_request" });
    const bad = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/uploads`,
      headers: { ...WRITE, cookie: f.cookies.owner },
      payload: { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 9000, extra: 1 },
    });
    expect(bad.statusCode).toBe(400);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("in pieces only over the one-request limit (the page's own rule): audio of the limit (4,096 here) or less is 400; one byte more starts", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const go = (name: string, bytes: number) =>
      start(app, f.cookies.owner, conv.id, { uploadId: crypto.randomUUID(), name, bytes });
    for (const [name, bytes] of [
      ["a.m4a", 1],
      ["a.m4a", 4096],
      ["a.MOV", 4096],
    ] as const) {
      const r = await go(name, bytes);
      expect([name, bytes, r.statusCode, r.json()]).toEqual([name, bytes, 400, { error: "invalid_request" }]);
    }
    expect(bigFiles(dataDir)).toEqual([]);
    expect((await go("a.m4a", 4097)).statusCode).toBe(201);
    expect((await go("a.MOV", 4097)).statusCode).toBe(201);
  });

  it("a piece: over 8 MB 413, the wrong size 400, out of order 409, a wrong hash 400 — each ends the upload", async () => {
    const { app, f, dataDir, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    const [p1, p2] = piecesOf(file);
    const begin = async () => {
      const uploadId = crypto.randomUUID();
      expect(
        (await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 })).statusCode,
      ).toBe(201);
      return uploadId;
    };
    const cases: [
      string,
      (id: string) => Promise<{ statusCode: number; json: () => unknown }>,
      number,
      string,
    ][] = [
      [
        "over a piece",
        (id) => put(app, f.cookies.owner, conv.id, id, 1, Buffer.alloc(PIECE + 1, 1)),
        413,
        "file_too_large",
      ],
      [
        "wrong size",
        (id) => put(app, f.cookies.owner, conv.id, id, 1, p1!.subarray(0, 100)),
        400,
        "upload_piece_size",
      ],
      ["out of order", (id) => put(app, f.cookies.owner, conv.id, id, 2, p2!), 409, "upload_piece_order"],
      ["beyond the last", (id) => put(app, f.cookies.owner, conv.id, id, 9, p2!), 409, "upload_piece_order"],
      [
        "wrong hash",
        (id) => put(app, f.cookies.owner, conv.id, id, 1, p1!, { sha: sha(p2!) }),
        400,
        "upload_piece_hash",
      ],
    ];
    for (const [what, send, status, error] of cases) {
      const id = await begin();
      const r = await send(id);
      expect([what, r.statusCode, r.json()]).toEqual([what, status, { error }]);
      // Ended: a correct piece now is not taken — it gets how the upload ended.
      const after = await put(app, f.cookies.owner, conv.id, id, 1, p1!);
      expect([what, after.statusCode, after.json()]).toEqual([what, status, { error }]);
    }
    // One line each, the late pieces none.
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(cases.map((c) => c[3]));
    expect(bigFiles(dataDir)).toEqual([]);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("a piece without its hash, a bad id or a bad number: 400 and nothing changes", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    const p1 = piecesOf(m4a(10_000))[0]!;
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1, { sha: "" })).statusCode).toBe(400);
    expect((await put(app, f.cookies.owner, conv.id, "not-a-uuid", 1, p1)).statusCode).toBe(400);
    const r = await app.inject({
      method: "PUT",
      url: `/api/conversations/${conv.id}/uploads/${uploadId}/pieces/x`,
      headers: {
        ...WRITE,
        cookie: f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-piece-sha256": sha(p1),
      },
      payload: p1,
    });
    expect(r.statusCode).toBe(400);
    // The upload is still there.
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1)).json()).toEqual({ received: PIECE });
  });

  it("#702 C1·C4 — an .aac over the one-request limit: in pieces, stored whole; one that is really an m4a is refused, nothing kept", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const fake = await sendAll(app, f.cookies.owner, conv.id, m4a(10_000), "가짜.aac");
    expect([fake.answer.statusCode, fake.answer.json()]).toEqual([415, { error: "file_type_mismatch" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
    // A tag longer than one piece: the frames start in the second.
    const file = Buffer.concat([id3(PIECE + 500), adts(5000)]);
    const { answer } = await sendAll(app, f.cookies.owner, conv.id, file, "녹음.aac");
    expect(answer.statusCode, answer.body).toBe(201);
    const up = answer.json<UploadedFile>();
    expect(up).toMatchObject({ kind: "aac", name: "녹음.aac", bytes: file.length });
    const row = app.files!.get(up.id)!;
    expect(row.sha256).toBe(sha(file));
    expect(fs.readFileSync(app.files!.pathOf(row)).equals(file)).toBe(true);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("finishing before every piece is 409 and ends the upload (nothing kept); content not what the extension says is 415", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(file)[0]!);
    expect(bigFiles(dataDir)).toHaveLength(1);
    const early = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([early.statusCode, early.json()]).toEqual([409, { error: "upload_incomplete" }]);
    // A final refusal: its pieces are gone at once, and what comes after it is refused the same way.
    expect(bigFiles(dataDir)).toEqual([]);
    const late = await put(app, f.cookies.owner, conv.id, uploadId, 2, piecesOf(file)[1]!);
    expect([late.statusCode, late.json()]).toEqual([409, { error: "upload_incomplete" }]);
    expect((await finish(app, f.cookies.owner, conv.id, uploadId)).statusCode).toBe(409);
    // A PNG named .m4a.
    const png = Buffer.alloc(9000, 1);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
    const { answer } = await sendAll(app, f.cookies.owner, conv.id, png, "가짜.m4a");
    expect([answer.statusCode, answer.json()]).toEqual([415, { error: "file_type_mismatch" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(bigFiles(dataDir)).toEqual([]);
  });
});

describe("C3 the same request again: a lost answer changes nothing", () => {
  it("the same start, the same piece, the same finish: one upload, one file, one log line", async () => {
    const { app, f, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    const body = { uploadId, name: "a.m4a", bytes: 10_000 };
    expect((await start(app, f.cookies.owner, conv.id, body)).statusCode).toBe(201);
    const [p1, p2, p3] = piecesOf(file);
    await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!);
    // The start again (its answer lost): where it stands.
    const again = await start(app, f.cookies.owner, conv.id, body);
    expect([again.statusCode, again.json()]).toMatchObject([200, { received: PIECE, pieces: 3 }]);
    // The same id with another size: a client error, the upload untouched.
    expect((await start(app, f.cookies.owner, conv.id, { ...body, bytes: 9999 })).statusCode).toBe(400);
    // The same piece again: taken by its bytes' hash, nothing added.
    const dup = await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!);
    expect([dup.statusCode, dup.json()]).toEqual([200, { received: PIECE }]);
    await put(app, f.cookies.owner, conv.id, uploadId, 2, p2!);
    await put(app, f.cookies.owner, conv.id, uploadId, 3, p3!);
    const one = await finish(app, f.cookies.owner, conv.id, uploadId);
    const two = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([one.statusCode, two.statusCode]).toEqual([201, 200]);
    expect(two.json<UploadedFile>().id).toBe(one.json<UploadedFile>().id);
    expect(app.files!.list(conv.id)).toHaveLength(1);
    expect(uploadedLines(log)).toHaveLength(1);
    // Asked from another conversation: not this one's.
    const other = app.conversations!.create(f.users.owner.id);
    expect((await finish(app, f.cookies.owner, other.id, uploadId)).statusCode).toBe(404);
  });

  it("two finishes at once (the first one's answer late, the page asked again): 201 and 200 with the same file — one file, one line", async () => {
    let hold: (() => Promise<void>) | undefined;
    const { app, f, log } = await newApp({ extra: { files: { beforeCommit: async () => hold?.() } } });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    for (const [k, p] of piecesOf(file).entries())
      await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let arrived!: () => void;
    const there = new Promise<void>((r) => (arrived = r));
    hold = async () => {
      arrived();
      await held;
    };
    const first = finish(app, f.cookies.owner, conv.id, uploadId);
    await there;
    hold = undefined;
    // The second ask comes while the first is storing it.
    const second = finish(app, f.cookies.owner, conv.id, uploadId);
    await sleep(50);
    release();
    const [one, two] = await Promise.all([first, second]);
    expect([one.statusCode, two.statusCode]).toEqual([201, 200]);
    expect(two.json<UploadedFile>().id).toBe(one.json<UploadedFile>().id);
    expect(app.files!.list(conv.id)).toHaveLength(1);
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["file_ok"]);
  });

  it("one upload id, one upload at a time: a file or a zip still coming in with it refuses a big start (400) and is taken", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    for (const route of ["files", "zips"]) {
      const uploadId = crypto.randomUUID();
      const { body, rest } = slowBody(
        route === "files" ? Buffer.from("메모 ") : Buffer.from("PK\u0005\u0006", "latin1"),
      );
      const pending = app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/${route}`,
        headers: {
          ...WRITE,
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(route === "files" ? "메모.txt" : "묶음.zip"),
          "x-upload-id": uploadId,
        },
        payload: body,
      });
      await vi.waitFor(() => expect(partFiles(dataDir)).toHaveLength(1));
      const big = await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
      expect([route, big.statusCode, big.json()]).toEqual([route, 400, { error: "invalid_request" }]);
      rest(route === "files" ? Buffer.from("끝\n") : Buffer.alloc(18));
      const done = await pending;
      // The file is stored; the (empty) zip is refused for its own reason — never for the big start.
      expect([route, done.statusCode]).toEqual([route, route === "files" ? 201 : 422]);
      expect(bigFiles(dataDir)).toEqual([]);
      // And its id is free again once that upload ended: a big start with it now is the store's rule (taken: 400).
    }
    expect(app.files!.list(conv.id)).toHaveLength(1);
  });

  it("an unfinished upload's id is its own: a one-request upload or a zip with it is refused (400), the upload goes on", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 })).statusCode,
    ).toBe(201);
    for (const route of ["files", "zips"]) {
      const r = await app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/${route}`,
        headers: {
          ...WRITE,
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(route === "files" ? "메모.txt" : "묶음.zip"),
          "x-upload-id": uploadId,
        },
        payload: Buffer.from("PK\u0005\u0006".padEnd(22, "\u0000"), "latin1"),
      });
      expect([route, r.statusCode, r.json()]).toEqual([route, 400, { error: "invalid_request" }]);
    }
    expect(app.files!.list(conv.id)).toEqual([]);
    for (const [k, p] of piecesOf(file).entries())
      expect((await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p)).statusCode).toBe(200);
    expect((await finish(app, f.cookies.owner, conv.id, uploadId)).statusCode).toBe(201);
    expect(app.files!.list(conv.id)).toHaveLength(1);
  });

  it("the same piece with other bytes ends the upload (409)", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(m4a(10_000))[0]!);
    const r = await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(m4a(10_000, 9))[0]!);
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_piece_conflict" }]);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("an unknown upload is 404 with this server's boot id", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const s = await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    const boot = s.json<{ boot: string }>().boot;
    const r = await finish(app, f.cookies.owner, conv.id, crypto.randomUUID());
    expect([r.statusCode, r.json()]).toEqual([404, { error: "upload_not_found", boot }]);
  });
});

describe("C4 cancel: by upload id, at once", () => {
  it("before the start: the start is refused and the record resolved", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    const r = await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("between pieces: gone at once; a late piece or finish is 409 upload_cancelled; a late start too (resolving the record); one log line", async () => {
    const { app, f, dataDir, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    const body = { uploadId, name: "a.m4a", bytes: 10_000 };
    await start(app, f.cookies.owner, conv.id, body);
    await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(file)[0]!);
    // Its file is named by whose upload it is (ids only — never a name or a size).
    expect(bigFiles(dataDir)).toEqual([`${f.users.owner.id}.${uploadId}.big`]);
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect(bigFiles(dataDir)).toEqual([]);
    const late = await put(app, f.cookies.owner, conv.id, uploadId, 2, piecesOf(file)[1]!);
    expect([late.statusCode, late.json()]).toEqual([409, { error: "upload_cancelled" }]);
    const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([fin.statusCode, fin.json()]).toEqual([409, { error: "upload_cancelled" }]);
    // The record stays for a late start of it — which it refuses (and so resolves).
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(true);
    const again = await start(app, f.cookies.owner, conv.id, body);
    expect([again.statusCode, again.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    // One upload, one line — the late requests add none.
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["upload_cancelled"]);
  });

  it("right before the finish: the finish is 409 upload_cancelled (never 404), and a late start after it logs nothing more", async () => {
    const { app, f, dataDir, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    const body = { uploadId, name: "a.m4a", bytes: 10_000 };
    await start(app, f.cookies.owner, conv.id, body);
    for (const [k, p] of piecesOf(file).entries())
      await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p);
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([fin.statusCode, fin.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect((await start(app, f.cookies.owner, conv.id, body)).statusCode).toBe(409);
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["upload_cancelled"]);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("while a piece comes in: its receive stops at once (409), nothing is kept", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    // A body that sends half a piece and then waits for ever.
    const slow = new Readable({ read() {} });
    slow.push(Buffer.alloc(PIECE / 2, 1));
    const pending = put(app, f.cookies.owner, conv.id, uploadId, 1, slow, {
      sha: sha(Buffer.alloc(PIECE, 1)),
      headers: { "content-length": String(PIECE) },
    });
    // Its first half written in place.
    await vi.waitFor(() => expect(onDisk(dataDir)).toBe(PIECE / 2));
    const t0 = Date.now();
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    const r = await pending;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
  });

  it("a backup holding the lock: a cancel ends the upload at once — its pieces go before the lock is free; a finish waiting for the lock is then 409", async () => {
    let hold: (() => Promise<void>) | undefined;
    const { app, f, dataDir, log } = await newApp({
      extra: { files: { beforeCommit: async () => hold?.() } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    // Between pieces.
    const a = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId: a, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, a, 1, piecesOf(file)[0]!);
    let lock = holdLock(app);
    const c1 = cancel(app, f.cookies.owner, a);
    let answered = false;
    void c1.then(() => (answered = true));
    await vi.waitFor(() => expect(bigFiles(dataDir)).toEqual([]), { timeout: 1000 });
    await sleep(100);
    // Its record waits for the lock; the pieces did not.
    expect(answered).toBe(false);
    await lock.release();
    expect((await c1).statusCode).toBe(200);
    expect(app.files!.isCancelled(f.users.owner.id, a)).toBe(true);
    // A finish already waiting for the lock.
    const b = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId: b, name: "a.m4a", bytes: 10_000 });
    for (const [k, p] of piecesOf(file).entries()) await put(app, f.cookies.owner, conv.id, b, k + 1, p);
    let arrived!: () => void;
    const there = new Promise<void>((r) => (arrived = r));
    hold = async () => arrived();
    lock = holdLock(app);
    const fin = finish(app, f.cookies.owner, conv.id, b);
    await there;
    hold = undefined;
    const c2 = cancel(app, f.cookies.owner, b);
    await vi.waitFor(() => expect(bigFiles(dataDir)).toEqual([]), { timeout: 1000 });
    await lock.release();
    const r = await fin;
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect((await c2).statusCode).toBe(200);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["upload_cancelled", "upload_cancelled"]);
  });

  it("the cancel says the upload's account: another account's is 409 account_mismatch and changes nothing", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(file)[0]!);
    const as = (account: string) =>
      app.inject({
        method: "DELETE",
        url: `/api/uploads/${uploadId}`,
        headers: { ...WRITE, cookie: f.cookies.owner, [ACCOUNT_HEADER]: account },
      });
    const other = await as(f.users.shared.id);
    expect([other.statusCode, other.json()]).toEqual([409, { error: "account_mismatch" }]);
    expect(bigFiles(dataDir)).toHaveLength(1);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 2, piecesOf(file)[1]!)).statusCode).toBe(200);
    expect((await as(f.users.owner.id)).statusCode).toBe(200);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("right before it is stored, or after: never kept (the store's cancel rule)", async () => {
    let hold: (() => Promise<void>) | undefined;
    const { app, f } = await newApp({ extra: { files: { beforeCommit: async () => hold?.() } } });
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    // During the finish: the store finds the record (not consumed before) and refuses.
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    for (const [k, p] of piecesOf(file).entries())
      await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let arrived!: () => void;
    const there = new Promise<void>((r) => (arrived = r));
    hold = async () => {
      arrived();
      await held;
    };
    const pending = finish(app, f.cookies.owner, conv.id, uploadId);
    await there;
    hold = undefined;
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    release();
    const r = await pending;
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
    // After: the stored, unsent file is deleted (as an upload's).
    const { uploadId: after, answer } = await sendAll(app, f.cookies.owner, conv.id, file);
    expect(answer.statusCode).toBe(201);
    expect((await cancel(app, f.cookies.owner, after)).statusCode).toBe(200);
    expect(app.files!.list(conv.id)).toEqual([]);
  });
});

describe("C5 kept an hour after the last piece, 6 hours in all, never across a restart", () => {
  it("59 minutes after a piece the next one is taken; past an hour the upload is gone (410)", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, dataDir, log } = await newApp({ clock });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [p1, p2, p3] = piecesOf(m4a(10_000));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!);
    clock.t += 59 * 60_000;
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 2, p2!)).statusCode).toBe(200);
    clock.t += 60 * 60_000 + 1000;
    const late = await put(app, f.cookies.owner, conv.id, uploadId, 3, p3!);
    expect([late.statusCode, late.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    expect(log.some((l) => l.msg === "file.upload_expired" && l.count === 1)).toBe(true);
  });

  it("a piece coming in across the hour is not taken (410, its file gone); the timer stops one still coming in past it (410)", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, dataDir } = await newApp({ clock });
    const conv = app.conversations!.create(f.users.owner.id);
    const [p1, p2] = piecesOf(m4a(10_000));
    for (const how of ["comes in after", "still coming in"] as const) {
      const uploadId = crypto.randomUUID();
      await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
      await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!);
      clock.t += 59 * 60_000;
      const { body, rest } = slowBody(p2!.subarray(0, 100));
      const pending = put(app, f.cookies.owner, conv.id, uploadId, 2, body, {
        sha: sha(p2!),
        headers: { "content-length": String(p2!.length) },
      });
      // Its first bytes written in place, behind piece 1.
      await vi.waitFor(() => expect(onDisk(dataDir)).toBe(PIECE + 100));
      clock.t += 60_000 + 1000;
      if (how === "comes in after") rest(p2!.subarray(100));
      else expect(app.bigUploads!.sweep()).toBe(1);
      const r = await pending;
      expect([how, r.statusCode, r.json()]).toEqual([how, 410, { error: "upload_expired" }]);
      expect(bigFiles(dataDir)).toEqual([]);
      expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
    }
  });

  it("the same start again past its time is 410 (never 200), and so is anything after it", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, dataDir } = await newApp({ clock });
    const conv = app.conversations!.create(f.users.owner.id);
    const body = { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 10_000 };
    expect((await start(app, f.cookies.owner, conv.id, body)).statusCode).toBe(201);
    clock.t += 60 * 60_000 + 1000;
    const again = await start(app, f.cookies.owner, conv.id, body);
    expect([again.statusCode, again.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    const piece = await put(app, f.cookies.owner, conv.id, body.uploadId, 1, piecesOf(m4a(10_000))[0]!);
    expect([piece.statusCode, piece.json()]).toEqual([410, { error: "upload_expired" }]);
    expect((await start(app, f.cookies.owner, conv.id, body)).statusCode).toBe(410);
  });

  it("past its time while its finish waits for the lock (a backup): 410, nothing stored", async () => {
    const clock = { t: 1_000_000 };
    let hold: (() => Promise<void>) | undefined;
    const { app, f, dataDir } = await newApp({
      clock,
      extra: { files: { beforeCommit: async () => hold?.() } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    for (const [k, p] of piecesOf(file).entries())
      await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p);
    let arrived!: () => void;
    const there = new Promise<void>((r) => (arrived = r));
    hold = async () => arrived();
    const lock = holdLock(app);
    const fin = finish(app, f.cookies.owner, conv.id, uploadId);
    await there;
    hold = undefined;
    clock.t += 60 * 60_000 + 1000;
    await lock.release();
    const r = await fin;
    expect([r.statusCode, r.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("pieces every 30 minutes: past 6 hours from its start it is gone all the same", async () => {
    const clock = { t: 1_000_000 };
    const { app, f } = await newApp({
      clock,
      extra: { bigUploads: { limits: { ...LIMITS, bigBytes: 200_000 } } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(100_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 100_000 });
    const pieces = piecesOf(file);
    let k = 0;
    for (; k < 12; k++) {
      expect((await put(app, f.cookies.owner, conv.id, uploadId, k + 1, pieces[k]!)).statusCode).toBe(200);
      clock.t += 30 * 60_000;
    }
    clock.t += 1000;
    expect((await put(app, f.cookies.owner, conv.id, uploadId, k + 1, pieces[k]!)).json()).toEqual({
      error: "upload_expired",
    });
  });

  it("one nothing comes for is removed by the timer (a count in the log)", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, dataDir, log } = await newApp({
      clock,
      extra: { bigUploads: { limits: { ...LIMITS, sweepMs: 20 } } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "a.m4a",
      bytes: 10_000,
    });
    expect(bigFiles(dataDir)).toHaveLength(1);
    clock.t += 60 * 60_000 + 1;
    await vi.waitFor(() => expect(bigFiles(dataDir)).toEqual([]));
    expect(log.some((l) => l.msg === "file.upload_expired" && l.count === 1)).toBe(true);
  });

  it("a restart (the folder's own database): the pieces go at start, a count is logged, the upload is unknown", async () => {
    const dataDir = path.join(tmp(), "data");
    const one = await newApp({ file: true, dataDir });
    const conv = one.app.conversations!.create(one.f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const s = await start(one.app, one.f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    const firstBoot = s.json<{ boot: string }>().boot;
    await put(one.app, one.f.cookies.owner, conv.id, uploadId, 1, piecesOf(m4a(10_000))[0]!);
    await closers.pop()!();
    expect(bigFiles(dataDir)).toHaveLength(1);
    const two = await newApp({ file: true, dataDir, family: false });
    expect(bigFiles(dataDir)).toEqual([]);
    expect(two.log.some((l) => l.msg === "file.upload_dropped" && l.count === 1)).toBe(true);
    // The sweep's own count is of store files only.
    expect(two.log.some((l) => l.msg === "file.swept")).toBe(false);
    // The same account's session, in the same database.
    const r = await finish(two.app, one.f.cookies.owner, conv.id, uploadId);
    expect(r.statusCode).toBe(404);
    expect(r.json<{ boot: string }>().boot).not.toBe(firstBoot);
  });
});

describe("C6 room: three a user, the server's room, the disk", () => {
  it("a fourth unfinished upload of one user is 429 (any tab or device)", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    for (let k = 0; k < 3; k++)
      expect(
        (
          await start(app, f.cookies.owner, conv.id, {
            uploadId: crypto.randomUUID(),
            name: "a.m4a",
            bytes: 9000,
          })
        ).statusCode,
      ).toBe(201);
    const r = await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "a.m4a",
      bytes: 9000,
    });
    expect([r.statusCode, r.json()]).toEqual([429, { error: "too_many_uploads" }]);
  });

  it("at the server's room — the declared sizes, exactly that much taken (spec ③): two starts at once that fit exactly are both taken; one byte less, one is 507 (10 times each)", async () => {
    // Exactly two uploads of 10,000 bytes: both.
    const exact = await newApp({ extra: { bigUploads: { limits: { ...LIMITS, totalBytes: 20_000 } } } });
    for (let n = 0; n < 10; n++) {
      const a = exact.app.conversations!.create(exact.f.users.owner.id);
      const b = exact.app.conversations!.create(exact.f.users.shared.id);
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      const [x, y] = await Promise.all([
        start(exact.app, exact.f.cookies.owner, a.id, { uploadId: ids[0], name: "a.m4a", bytes: 10_000 }),
        start(exact.app, exact.f.cookies.shared, b.id, { uploadId: ids[1], name: "b.m4a", bytes: 10_000 }),
      ]);
      expect([x.statusCode, y.statusCode]).toEqual([201, 201]);
      await cancel(exact.app, exact.f.cookies.owner, ids[0]!);
      await cancel(exact.app, exact.f.cookies.shared, ids[1]!);
      await vi.waitFor(() => expect(exact.app.bigUploads!.size).toBe(0));
    }
    // One byte less than two: one of them.
    const { app, f } = await newApp({ extra: { bigUploads: { limits: { ...LIMITS, totalBytes: 19_999 } } } });
    for (let n = 0; n < 10; n++) {
      const a = app.conversations!.create(f.users.owner.id);
      const b = app.conversations!.create(f.users.shared.id);
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      const [x, y] = await Promise.all([
        start(app, f.cookies.owner, a.id, { uploadId: ids[0], name: "a.m4a", bytes: 10_000 }),
        start(app, f.cookies.shared, b.id, { uploadId: ids[1], name: "b.m4a", bytes: 10_000 }),
      ]);
      expect([x.statusCode, y.statusCode].sort()).toEqual([201, 507]);
      expect((x.statusCode === 507 ? x : y).json()).toEqual({ error: "upload_disk_full" });
      // The room is free again for the next round.
      if (x.statusCode === 201) await cancel(app, f.cookies.owner, ids[0]!);
      else await cancel(app, f.cookies.shared, ids[1]!);
      await vi.waitFor(() => expect(app.bigUploads!.size).toBe(0));
    }
  });

  it("at the server's room: pieces of both uploads at once are taken (their room is held from the start); a start then is 507 (10 times)", async () => {
    const { app, f } = await newApp({
      extra: { bigUploads: { limits: { ...LIMITS, totalBytes: 20_000 } } },
    });
    const p1 = piecesOf(m4a(10_000))[0]!;
    for (let n = 0; n < 10; n++) {
      const conv = app.conversations!.create(f.users.owner.id);
      const ids = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      for (const id of ids.slice(0, 2))
        expect(
          (await start(app, f.cookies.owner, conv.id, { uploadId: id, name: "a.m4a", bytes: 10_000 }))
            .statusCode,
        ).toBe(201);
      const [a, b, c] = await Promise.all([
        put(app, f.cookies.owner, conv.id, ids[0]!, 1, p1),
        put(app, f.cookies.owner, conv.id, ids[1]!, 1, p1),
        start(app, f.cookies.owner, conv.id, { uploadId: ids[2], name: "a.m4a", bytes: 10_000 }),
      ]);
      expect([a.statusCode, b.statusCode, c.statusCode]).toEqual([200, 200, 507]);
      for (const id of ids.slice(0, 2)) await cancel(app, f.cookies.owner, id);
      expect(app.bigUploads!.size).toBe(0);
    }
  });

  it("the disk at its margin, room for one piece: two pieces at once — one is taken, the other is 507 and its upload ends (10 times)", async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const { app, f, dataDir } = await newApp({ free: () => free });
    const p1 = piecesOf(m4a(10_000))[0]!;
    for (let n = 0; n < 10; n++) {
      free = Number.MAX_SAFE_INTEGER;
      const conv = app.conversations!.create(f.users.owner.id);
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      for (const id of ids)
        await start(app, f.cookies.owner, conv.id, { uploadId: id, name: "a.m4a", bytes: 10_000 });
      // The margin (1,000) and one piece.
      free = 1000 + PIECE;
      const rs = await Promise.all(ids.map((id) => put(app, f.cookies.owner, conv.id, id, 1, p1)));
      expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 507]);
      expect(rs.find((r) => r.statusCode === 507)!.json()).toEqual({ error: "upload_disk_full" });
      expect(bigFiles(dataDir)).toHaveLength(1);
      for (const id of ids) await cancel(app, f.cookies.owner, id);
      expect(app.bigUploads!.size).toBe(0);
    }
  });

  it("the disk: a start needs its size over the margin; a piece below the margin ends the upload (507)", async () => {
    let free = 10_000 + 1000;
    const { app, f, dataDir } = await newApp({ free: () => free });
    const conv = app.conversations!.create(f.users.owner.id);
    const short = await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "a.m4a",
      bytes: 10_001,
    });
    expect([short.statusCode, short.json()]).toEqual([507, { error: "upload_disk_full" }]);
    const uploadId = crypto.randomUUID();
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 })).statusCode,
    ).toBe(201);
    free = 999;
    const r = await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(m4a(10_000))[0]!);
    expect([r.statusCode, r.json()]).toEqual([507, { error: "upload_disk_full" }]);
    expect(bigFiles(dataDir)).toEqual([]);
  });
});

describe("C8 who may: the conversation's owner, this session's account; names masked; codes logged", () => {
  it("a shared viewer and a stranger get 403 at every step; another account's session 409; nothing is kept", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    shareWithShared(f, conv.id);
    const uploadId = crypto.randomUUID();
    for (const cookie of [f.cookies.shared, f.cookies.stranger]) {
      expect((await start(app, cookie, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 })).statusCode).toBe(
        403,
      );
      expect((await put(app, cookie, conv.id, uploadId, 1, m4a(PIECE))).statusCode).toBe(403);
      expect((await finish(app, cookie, conv.id, uploadId)).statusCode).toBe(403);
    }
    // Without the CSRF header: refused before anything.
    const noCsrf = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/uploads`,
      headers: { ...LOCAL, cookie: f.cookies.owner },
      payload: { uploadId, name: "a.m4a", bytes: 10_000 },
    });
    expect(noCsrf.statusCode).toBe(403);
    // A write decided for another account (#308): refused, nothing started.
    const other = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/uploads`,
      headers: { ...WRITE, cookie: f.cookies.owner, [ACCOUNT_HEADER]: f.users.shared.id },
      payload: { uploadId, name: "a.m4a", bytes: 10_000 },
    });
    expect([other.statusCode, other.json()]).toEqual([409, { error: "account_mismatch" }]);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("a piece of a real upload without the CSRF header, from another origin, or for another account: refused, nothing taken", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const p1 = piecesOf(m4a(10_000))[0]!;
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    const send = (headers: Record<string, string>) =>
      app.inject({
        method: "PUT",
        url: `/api/conversations/${conv.id}/uploads/${uploadId}/pieces/1`,
        headers: {
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-piece-sha256": sha(p1),
          ...headers,
        },
        payload: p1,
      });
    const noCsrf = await send({ ...LOCAL, origin: "http://localhost:3000" });
    expect([noCsrf.statusCode, noCsrf.json()]).toEqual([403, { error: "csrf" }]);
    const elsewhere = await send({ ...WRITE, origin: "https://elsewhere.example" });
    expect([elsewhere.statusCode, elsewhere.json()]).toEqual([403, { error: "csrf" }]);
    const otherAccount = await send({ ...WRITE, [ACCOUNT_HEADER]: f.users.shared.id });
    expect([otherAccount.statusCode, otherAccount.json()]).toEqual([409, { error: "account_mismatch" }]);
    // Nothing was taken: piece 1 is still the first, and the upload goes on.
    const again = await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    expect(again.json()).toMatchObject({ received: 0 });
    const ok = await send({ ...WRITE, [ACCOUNT_HEADER]: f.users.owner.id });
    expect([ok.statusCode, ok.json()]).toEqual([200, { received: PIECE }]);
  });

  it("another user's upload id: their cancel, pieces and finish change nothing of the owner's upload", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const theirs = app.conversations!.create(f.users.stranger.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    expect((await cancel(app, f.cookies.stranger, uploadId)).statusCode).toBe(200);
    // Theirs is a record of their own (cancels are per user, spec v2 보충 ③): their late requests meet it — nothing of
    // the owner's upload is touched.
    const piece = await put(app, f.cookies.stranger, theirs.id, uploadId, 1, piecesOf(file)[0]!);
    expect([piece.statusCode, piece.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect((await finish(app, f.cookies.stranger, theirs.id, uploadId)).statusCode).toBe(409);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    for (const [k, p] of piecesOf(file).entries())
      expect((await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p)).statusCode).toBe(200);
    expect((await finish(app, f.cookies.owner, conv.id, uploadId)).statusCode).toBe(201);
  });

  it("a known secret in the name: masked in the row, the list and the answers; never in a log", async () => {
    const { app, f, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const secret = `sk-ant-BIGNAMESECRET${"q".repeat(24)}`;
    knownSecrets.add(secret);
    closers.push(() => knownSecrets.remove(secret));
    const { answer } = await sendAll(app, f.cookies.owner, conv.id, m4a(10_000), `회의-${secret}.m4a`);
    expect(answer.statusCode).toBe(201);
    const listed = await app.inject({
      method: "GET",
      url: `/api/conversations/${conv.id}/files`,
      headers: { ...LOCAL, cookie: f.cookies.owner },
    });
    for (const text of [
      answer.body,
      listed.body,
      JSON.stringify(app.files!.list(conv.id)),
      JSON.stringify(log),
    ])
      expect(text).not.toContain(secret);
    expect(answer.json<UploadedFile>().name).toContain("회의-");
  });

  it("every result code is loggable, and the two lists are the same", () => {
    expect([...LOGGABLE_FILE_CODES].sort()).toEqual([...FILE_CODES].sort());
  });
});

describe("C9 the conversation's 20 places", () => {
  it("full: the start is refused (409); a place taken meanwhile: the finish is refused, nothing kept", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const add = (n: number) =>
      Promise.all(
        Array.from({ length: n }, (_, k) =>
          app.inject({
            method: "POST",
            url: `/api/conversations/${conv.id}/files`,
            headers: {
              ...WRITE,
              cookie: f.cookies.owner,
              "content-type": "application/octet-stream",
              "x-file-name": encodeURIComponent(`t${k}.txt`),
              "x-upload-id": crypto.randomUUID(),
            },
            payload: Buffer.from(`file ${k}\n`),
          }),
        ),
      );
    await add(19);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    for (const [k, p] of piecesOf(file).entries())
      await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p);
    // Another tab takes the last place.
    expect((await add(1))[0]!.statusCode).toBe(201);
    const r = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([r.statusCode, r.json()]).toEqual([409, { error: "too_many_files" }]);
    expect(app.files!.list(conv.id)).toHaveLength(20);
    expect(bigFiles(dataDir)).toEqual([]);
    const full = await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "b.m4a",
      bytes: 9000,
    });
    expect([full.statusCode, full.json()]).toEqual([409, { error: "too_many_files" }]);
  });

  it("two big uploads finishing at once for the last place: exactly one is kept (10 times)", async () => {
    const { app, f, db } = await newApp();
    for (let n = 0; n < 10; n++) {
      const conv = app.conversations!.create(f.users.owner.id);
      for (let k = 0; k < 19; k++)
        db.$client
          .prepare(
            `INSERT INTO files (id, user_id, conversation_id, message_id, upload_id, name, kind, media_type, bytes, sha256, created_at)
             VALUES (?, ?, ?, NULL, NULL, ?, 'txt', 'text/plain', 1, '', ?)`,
          )
          .run(crypto.randomUUID(), f.users.owner.id, conv.id, `t${k}.txt`, Date.now());
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      const file = m4a(10_000);
      for (const id of ids) {
        await start(app, f.cookies.owner, conv.id, { uploadId: id, name: "a.m4a", bytes: 10_000 });
        for (const [k, p] of piecesOf(file).entries()) await put(app, f.cookies.owner, conv.id, id, k + 1, p);
      }
      const rs = await Promise.all(ids.map((id) => finish(app, f.cookies.owner, conv.id, id)));
      expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(app.files!.list(conv.id)).toHaveLength(20);
    }
  });
});

describe("C10 the backup lock, write failures", () => {
  it("a backup holding the lock: the finish waits and then stores; the pieces were never in a backup root", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    for (const [k, p] of piecesOf(file).entries())
      await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const backup = app.fileWrites.exclusive(() => held);
    const pending = finish(app, f.cookies.owner, conv.id, uploadId);
    let done = false;
    void pending.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 100));
    expect(done).toBe(false);
    release();
    await backup;
    expect((await pending).statusCode).toBe(201);
  });

  it("real backups: the pieces under way are in none; the stored file is in the next one, as stored", async () => {
    const { app, f, dataDir, backupDir } = await newApp({ backup: true });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(10_000);
    const pieces = piecesOf(file);
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, uploadId, 1, pieces[0]!);
    await put(app, f.cookies.owner, conv.id, uploadId, 2, pieces[1]!);
    expect(bigFiles(dataDir)).toHaveLength(1);
    const everything = (dir: string): string[] =>
      fs.readdirSync(dir, { recursive: true, encoding: "utf8" }).map((n) => n.split(path.sep).join("/"));
    const one = await app.backups!.run("manual");
    expect(one.ok).toBe(true);
    const first = path.join(backupDir, (one as { item: { id: string } }).item.id);
    expect(everything(first).filter((n) => n.includes("uploads-tmp") || n.endsWith(".big"))).toEqual([]);
    const m1 = JSON.parse(fs.readFileSync(path.join(first, "manifest.json"), "utf8")) as {
      files: { path: string }[];
    };
    expect(m1.files.filter((e) => e.path.includes(conv.id))).toEqual([]);
    await put(app, f.cookies.owner, conv.id, uploadId, 3, pieces[2]!);
    const done = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect(done.statusCode).toBe(201);
    const row = app.files!.get(done.json<UploadedFile>().id)!;
    const two = await app.backups!.run("manual");
    expect(two.ok).toBe(true);
    const second = path.join(backupDir, (two as { item: { id: string } }).item.id);
    const m2 = JSON.parse(fs.readFileSync(path.join(second, "manifest.json"), "utf8")) as {
      files: { path: string; bytes: number; sha256: string }[];
    };
    const rel = `files/${f.users.owner.id}/${conv.id}/${row.id}`;
    expect(m2.files.find((e) => e.path === rel)).toEqual({ path: rel, bytes: 10_000, sha256: sha(file) });
    expect(fs.readFileSync(path.join(second, rel)).equals(file)).toBe(true);
    expect(everything(second).filter((n) => n.includes("uploads-tmp") || n.endsWith(".big"))).toEqual([]);
  });

  it("the finish's fsync, the move into place, the row's insert failing: 500 upload_failed, nothing left anywhere (each)", async () => {
    let fail: string | undefined;
    const eio = (step: string) => {
      if (step === fail) throw Object.assign(new Error("injected"), { code: "EIO" });
    };
    const { app, f, dataDir } = await newApp({
      extra: { files: { uploadFault: eio }, bigUploads: { fault: eio } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    for (const step of ["fsync", "rename", "insert"]) {
      fail = step;
      const { answer } = await sendAll(app, f.cookies.owner, conv.id, file);
      expect([step, answer.statusCode, answer.json()]).toEqual([step, 500, { error: "upload_failed" }]);
      expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
      expect(app.files!.list(conv.id)).toEqual([]);
      const stored = path.join(dataDir, "files", f.users.owner.id, conv.id);
      expect(fs.existsSync(stored) ? fs.readdirSync(stored) : []).toEqual([]);
    }
    fail = undefined;
    expect((await sendAll(app, f.cookies.owner, conv.id, file)).answer.statusCode).toBe(201);
  });

  it("a write of part of a piece is written to its end (the stored file's own SHA-256 is the row's); one that writes nothing is 500", async () => {
    let none = false;
    const { app, f, dataDir } = await newApp({
      extra: {
        bigUploads: {
          // Short writes: one byte fewer than asked each time (the loop asks again for the rest).
          writeAt: async (fh, buf, offset, length, position) =>
            none ? 0 : (await fh.write(buf, offset, Math.max(1, length - 1), position)).bytesWritten,
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    const { answer } = await sendAll(app, f.cookies.owner, conv.id, file);
    expect(answer.statusCode).toBe(201);
    const row = app.files!.get(answer.json<UploadedFile>().id)!;
    const stored = fs.readFileSync(app.files!.pathOf(row));
    expect(sha(stored)).toBe(row.sha256);
    expect(stored.equals(file)).toBe(true);
    none = true;
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    const r = await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(file)[0]!);
    expect([r.statusCode, r.json()]).toEqual([500, { error: "upload_failed" }]);
    expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
  });

  it("a piece that cannot be written, a store that fails: 500 upload_failed, nothing left anywhere", async () => {
    let fail: "write" | "store" | undefined;
    const { app, f, dataDir } = await newApp({
      extra: {
        bigUploads: {
          fault: (step) => {
            if (step === fail) throw Object.assign(new Error("injected"), { code: "EIO" });
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    fail = "write";
    const a = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId: a, name: "a.m4a", bytes: 10_000 });
    const r = await put(app, f.cookies.owner, conv.id, a, 1, piecesOf(file)[0]!);
    expect([r.statusCode, r.json()]).toEqual([500, { error: "upload_failed" }]);
    expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
    fail = "store";
    const { answer } = await sendAll(app, f.cookies.owner, conv.id, file);
    expect([answer.statusCode, answer.json()]).toEqual([500, { error: "upload_failed" }]);
    expect(fs.readdirSync(path.join(dataDir, "uploads-tmp"))).toEqual([]);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("50 MB and less, one request as before: a 51 MB text is still refused by its length (413)", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const r = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/files`,
      headers: {
        ...WRITE,
        cookie: f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent("큰.m4a"),
        "x-upload-id": crypto.randomUUID(),
        "content-length": String(51 * 1024 * 1024),
      },
      payload: Buffer.alloc(16),
    });
    expect([r.statusCode, r.json()]).toEqual([413, { error: "file_too_large" }]);
  });
});

// ---- Review 2 of #376: the state model (docs/ops.md §24.1) — one test per finding, from the reviewer's reproductions.

/** A one-request upload whose body is still coming in (a slow body): its answer once `rest` is sent. */
function slowFile(app: App, cookie: string, conversationId: string, uploadId: string, name = "메모.txt") {
  const { body, rest } = slowBody(Buffer.from("메모 "));
  const answer = app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/files`,
    headers: {
      ...WRITE,
      cookie,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": uploadId,
    },
    payload: body,
  });
  return { answer, rest: () => rest(Buffer.from("끝\n")) };
}

describe("review 2 — the upload id is its holder's: a cancel's record only the holder resolves", () => {
  it("a file being received is cancelled (200); a big start with its id is refused (400) and leaves the record; the file is then refused (409), nothing stored", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = slowFile(app, f.cookies.owner, conv.id, uploadId);
    await vi.waitFor(() => expect(partFiles(dataDir)).toHaveLength(1));
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(true);
    // Before: the big start took the record (409) and the file was stored (201).
    const big = await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    expect([big.statusCode, big.json()]).toEqual([400, { error: "invalid_request" }]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(true);
    file.rest();
    const r = await file.answer;
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("a start answered from a cancelled end of its id leaves alone the record of a file being received with that id: the file is refused (409), not stored", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const body = { uploadId, name: "a.m4a", bytes: 10_000 };
    // A big upload of that id, cancelled: remembered as cancelled; its late start resolves its record.
    expect((await start(app, f.cookies.owner, conv.id, body)).statusCode).toBe(201);
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect((await start(app, f.cookies.owner, conv.id, body)).statusCode).toBe(409);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    // Then a file with that id, being received, and its cancel.
    const file = slowFile(app, f.cookies.owner, conv.id, uploadId);
    await vi.waitFor(() => expect(partFiles(dataDir)).toHaveLength(1));
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    // The start again: 409 from what it remembers — the file's record is the file's.
    const again = await start(app, f.cookies.owner, conv.id, body);
    expect([again.statusCode, again.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(true);
    file.rest();
    const r = await file.answer;
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("a piece's file that cannot be opened in place: the big upload ends (500, nothing left); a one-request file's temporary file that cannot be made: its id is given back (the same id then goes)", async () => {
    let fail = false;
    const { app, f, dataDir } = await newApp({
      extra: {
        files: {
          uploadFault: (step) => {
            if (fail && step === "temp") throw Object.assign(new Error("injected"), { code: "EIO" });
          },
        },
        bigUploads: {
          fault: (step) => {
            if (fail && step === "write") throw Object.assign(new Error("injected"), { code: "EIO" });
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    fail = true;
    const r = await put(app, f.cookies.owner, conv.id, uploadId, 1, piecesOf(m4a(10_000))[0]!);
    expect([r.statusCode, r.json()]).toEqual([500, { error: "upload_failed" }]);
    expect(app.bigUploads!.size).toBe(0);
    expect(bigFiles(dataDir)).toEqual([]);
    // A one-request file: its request fails, its id is free again at once.
    const fileId = crypto.randomUUID();
    const send = () =>
      app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/files`,
        headers: {
          ...WRITE,
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent("메모.txt"),
          "x-upload-id": fileId,
        },
        payload: Buffer.from("메모\n"),
      });
    expect((await send()).statusCode).toBe(500);
    fail = false;
    expect((await send()).statusCode).toBe(201);
  });
});

describe("review 2 — one end for every final outcome: remembered, one line", () => {
  it("a start refused for a cancel on record, sent again: 409 both times — never a session (it was 409 → 201); one line", async () => {
    const { app, f, dataDir, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    const body = { uploadId, name: "a.m4a", bytes: 10_000 };
    const one = await start(app, f.cookies.owner, conv.id, body);
    const two = await start(app, f.cookies.owner, conv.id, body);
    expect([one.statusCode, two.statusCode]).toEqual([409, 409]);
    expect(app.bigUploads!.size).toBe(0);
    expect(bigFiles(dataDir)).toEqual([]);
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["upload_cancelled"]);
  });

  it("a start too large, sent again: 413 both times and one `file.uploaded` line (it was two)", async () => {
    const { app, f, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const body = { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 20_001 };
    const one = await start(app, f.cookies.owner, conv.id, body);
    const two = await start(app, f.cookies.owner, conv.id, body);
    expect([one.statusCode, two.statusCode]).toEqual([413, 413]);
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["file_too_large"]);
  });

  it("an upload past its time ends with its one `file.uploaded` line (upload_expired) — by the timer and by a request alike", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, log } = await newApp({ clock });
    const conv = app.conversations!.create(f.users.owner.id);
    const [a, b] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const uploadId of [a, b])
      await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    clock.t += 60 * 60_000 + 1000;
    // b by a request of it, a by the timer.
    expect((await put(app, f.cookies.owner, conv.id, b, 1, piecesOf(m4a(10_000))[0]!)).statusCode).toBe(410);
    expect(app.bigUploads!.sweep()).toBe(1);
    expect(uploadedLines(log).map((l) => l.fileCode)).toEqual(["upload_expired", "upload_expired"]);
    // And their count: 1 (the request's) and 1 (the timer's).
    expect(log.filter((l) => l.msg === "file.upload_expired").map((l) => l.count)).toEqual([1, 1]);
  });

  it("the memory of ends is bounded per user: at the bound a new start is 429 `too_many_recent_uploads` — never taken: neither remembered nor logged, the same start twice gives it twice; a malformed id is still 400; every end remembered keeps its answer for its 6 hours (410 never becomes 201)", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, log } = await newApp({
      clock,
      extra: { bigUploads: { limits: { ...LIMITS, endedPerUser: 4 } } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const expired = { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 10_000 };
    expect((await start(app, f.cookies.owner, conv.id, expired)).statusCode).toBe(201);
    clock.t += 60 * 60_000 + 1000;
    expect(app.bigUploads!.sweep()).toBe(1);
    // Three more ends (refusals at their start): the bound of 4 is reached.
    for (let k = 0; k < 3; k++)
      expect(
        (
          await start(app, f.cookies.owner, conv.id, {
            uploadId: crypto.randomUUID(),
            name: "a.m4a",
            bytes: 20_001,
          })
        ).statusCode,
      ).toBe(413);
    const lines = uploadedLines(log).length;
    const fresh = { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 10_000 };
    for (let k = 0; k < 2; k++) {
      const over = await start(app, f.cookies.owner, conv.id, fresh);
      expect([over.statusCode, over.json()]).toEqual([429, { error: "too_many_recent_uploads" }]);
    }
    // Never taken: no `file.uploaded` line (spec ②), and its id is not held.
    expect(uploadedLines(log)).toHaveLength(lines);
    expect(app.files!.reserveUpload(f.users.owner.id, fresh.uploadId)).toBe(true);
    app.files!.releaseUpload(f.users.owner.id, fresh.uploadId);
    // The id first: a malformed one is 400 at the bound too (it was 429).
    const bad = await start(app, f.cookies.owner, conv.id, {
      uploadId: "not-an-id",
      name: "a.m4a",
      bytes: 10_000,
    });
    expect([bad.statusCode, bad.json()]).toEqual([400, { error: "invalid_request" }]);
    // The first end is still remembered: its start again is 410, not a new upload.
    const again = await start(app, f.cookies.owner, conv.id, expired);
    expect([again.statusCode, again.json()]).toEqual([410, { error: "upload_expired" }]);
    // Another user is not held up by it.
    const other = app.conversations!.create(f.users.shared.id);
    expect(
      (
        await start(app, f.cookies.shared, other.id, {
          uploadId: crypto.randomUUID(),
          name: "a.m4a",
          bytes: 10_000,
        })
      ).statusCode,
    ).toBe(201);
    // Past 6 hours the ends are forgotten: room again.
    clock.t += 6 * 60 * 60_000 + 1000;
    app.bigUploads!.sweep();
    expect(
      (
        await start(app, f.cookies.owner, conv.id, {
          uploadId: crypto.randomUUID(),
          name: "a.m4a",
          bytes: 10_000,
        })
      ).statusCode,
    ).toBe(201);
  });

  it("a finish with the id of a plain upload (a TXT, a small M4A) is 404 — never that file (it was 200)", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    for (const [name, bytes] of [
      ["메모.txt", Buffer.from("메모\n")],
      ["짧은 녹음.m4a", m4a(1000)],
    ] as const) {
      const uploadId = crypto.randomUUID();
      const r = await app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/files`,
        headers: {
          ...WRITE,
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(name),
          "x-upload-id": uploadId,
        },
        payload: bytes,
      });
      expect(r.statusCode, r.body).toBe(201);
      const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
      expect([name, fin.statusCode, fin.json<{ error: string }>().error]).toEqual([
        name,
        404,
        "upload_not_found",
      ]);
    }
  });
});

describe("review 2 — deadlines after every wait, room by each piece's real length", () => {
  it("a write in place that crosses the hour after the last piece, or 6 hours after the start (6 h + 1 ms): 410, nothing kept (it was 200)", async () => {
    for (const which of ["an hour after the last piece", "6 hours after the start"] as const) {
      const clock = { t: 1_000_000 };
      let during: (() => void) | undefined;
      const { app, f, dataDir } = await newApp({
        clock,
        extra: {
          bigUploads: {
            // The hour out of the way for the 6-hour case.
            limits: which === "6 hours after the start" ? { ...LIMITS, idleMs: 7 * 60 * 60_000 } : LIMITS,
            writeAt: async (fh, buf, offset, length, position) => {
              during?.();
              return (await fh.write(buf, offset, length, position)).bytesWritten;
            },
          },
        },
      });
      const conv = app.conversations!.create(f.users.owner.id);
      const uploadId = crypto.randomUUID();
      const [p1, p2] = piecesOf(m4a(10_000));
      await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
      expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!)).statusCode).toBe(200);
      // Just before the deadline when piece 2 comes in; past it (by 1 ms) once it is written.
      clock.t += which === "6 hours after the start" ? 6 * 60 * 60_000 - 1 : 60 * 60_000 - 1;
      during = () => {
        clock.t += 2;
        during = undefined;
      };
      const r = await put(app, f.cookies.owner, conv.id, uploadId, 2, p2!);
      expect([which, r.statusCode, r.json()]).toEqual([which, 410, { error: "upload_expired" }]);
      expect(bigFiles(dataDir)).toEqual([]);
      expect(app.bigUploads!.size).toBe(0);
    }
  });

  it("a short last piece needs room for its own length (1,808 bytes, not a whole piece); the volume filling while a piece comes in: 507", async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const { app, f, dataDir } = await newApp({ free: () => free });
    const conv = app.conversations!.create(f.users.owner.id);
    const file = m4a(10_000);
    const pieces = piecesOf(file);
    expect(pieces.map((p) => p.length)).toEqual([4096, 4096, 1808]);
    const a = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId: a, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, a, 1, pieces[0]!);
    await put(app, f.cookies.owner, conv.id, a, 2, pieces[1]!);
    // The margin (1,000) and 3,000 bytes: the last piece's 1,808 fit (a whole piece would not).
    free = 4000;
    const last = await put(app, f.cookies.owner, conv.id, a, 3, pieces[2]!);
    expect([last.statusCode, last.json()]).toEqual([200, { received: 10_000 }]);
    expect((await finish(app, f.cookies.owner, conv.id, a)).statusCode).toBe(201);
    // The volume fills while a piece comes in: looked at again once it is in.
    free = Number.MAX_SAFE_INTEGER;
    const b = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId: b, name: "a.m4a", bytes: 10_000 });
    const { body, rest } = slowBody(pieces[0]!.subarray(0, 100));
    const pending = put(app, f.cookies.owner, conv.id, b, 1, body, {
      sha: sha(pieces[0]!),
      headers: { "content-length": String(PIECE) },
    });
    // Its first 100 bytes written in place.
    await vi.waitFor(() => expect(onDisk(dataDir)).toBe(100));
    free = 500;
    rest(pieces[0]!.subarray(100));
    const r = await pending;
    expect([r.statusCode, r.json()]).toEqual([507, { error: "upload_disk_full" }]);
    expect(bigFiles(dataDir)).toEqual([]);
  });
});

describe("review 2 — the latency probe of C10(b) (big-upload-size.test.ts)", () => {
  it("measures a stall right before it is stopped — the probe due during it still runs (it was dropped)", async () => {
    const probes = probeEvery(50, async () => {});
    await sleep(120);
    // The event loop held for 300 ms, and the probes stopped right after (as a finish answering after a stall).
    const until = performance.now() + 300;
    while (performance.now() < until) {
      // busy
    }
    const { slowest, count } = await probes.stop();
    expect(slowest).toBeGreaterThanOrEqual(250);
    expect(count).toBeGreaterThan(1);
  });
});

// ---- Review 3 of #376: what is written is what is held (docs/ops.md §24.1) — the reviewers' reproductions.

/** The volume as it fills: `base` less the bytes in the big uploads' files (`fixed` while set — for the starts). */
function volume(dataDir: () => string) {
  const v = {
    base: 0,
    fixed: Number.MAX_SAFE_INTEGER as number | undefined,
    free: () => v.fixed ?? v.base - onDisk(dataDir()),
  };
  return v;
}

describe("review 3 — a piece writes no more than its length, in place; the room it holds is what it writes", () => {
  it("a piece of unknown length longer than its own: never more than its length written (1 byte of 3,048) — 400 `upload_piece_size`; over 8 MB (a piece): 413 at once", async () => {
    let furthest = 0;
    const { app, f, dataDir } = await newApp({
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            furthest = Math.max(furthest, position + length);
            return (await fh.write(buf, offset, length, position)).bytesWritten;
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    // A last piece of 1 byte, sent with 3,048 and no length.
    const a = crypto.randomUUID();
    const file = m4a(PIECE + 1);
    await start(app, f.cookies.owner, conv.id, { uploadId: a, name: "a.m4a", bytes: PIECE + 1 });
    expect((await put(app, f.cookies.owner, conv.id, a, 1, file.subarray(0, PIECE))).statusCode).toBe(200);
    const long = Buffer.alloc(3048, 9);
    const r = await put(app, f.cookies.owner, conv.id, a, 2, Readable.from([long]), { sha: sha(long) });
    expect([r.statusCode, r.json()]).toEqual([400, { error: "upload_piece_size" }]);
    expect(furthest).toBe(PIECE + 1);
    expect(bigFiles(dataDir)).toEqual([]);
    // A whole piece sent with a byte more than 8 MB (here: a piece) and no length: 413 — still never past its length.
    furthest = 0;
    const b = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId: b, name: "a.m4a", bytes: 10_000 });
    const over = Buffer.alloc(PIECE + 1, 9);
    const t = await put(app, f.cookies.owner, conv.id, b, 1, Readable.from([over]), { sha: sha(over) });
    expect([t.statusCode, t.json()]).toEqual([413, { error: "file_too_large" }]);
    expect(furthest).toBeLessThanOrEqual(PIECE);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("the volume falling below the margin while the last piece is written in place: 507 before any success — the finish is never 201 (it was 200 · 201)", async () => {
    let free = Number.MAX_SAFE_INTEGER;
    // The margin goes while the last piece is written (armed once it starts).
    const fill = { armed: false };
    const { app, f, dataDir } = await newApp({
      free: () => free,
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            if (fill.armed) free = 500;
            return (await fh.write(buf, offset, length, position)).bytesWritten;
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const pieces = piecesOf(m4a(10_000));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    for (const k of [1, 2]) await put(app, f.cookies.owner, conv.id, uploadId, k, pieces[k - 1]!);
    // Room for the last piece when it starts; the margin (1,000) is gone while it is written (500).
    free = 1000 + 1808;
    fill.armed = true;
    const last = await put(app, f.cookies.owner, conv.id, uploadId, 3, pieces[2]!);
    expect([last.statusCode, last.json()]).toEqual([507, { error: "upload_disk_full" }]);
    const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([fin.statusCode, fin.json()]).toEqual([507, { error: "upload_disk_full" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("two pieces at once that fit exactly (the margin and 4,096 × 2) are both taken; a byte less, one is 507 (10 times each) — what one wrote is not counted again", async () => {
    let dataDir = "";
    const v = volume(() => dataDir);
    const made = await newApp({ free: () => v.free() });
    dataDir = made.dataDir;
    const { app, f } = made;
    const p1 = piecesOf(m4a(10_000))[0]!;
    for (const [base, want] of [
      [1000 + 2 * PIECE, [200, 200]],
      [1000 + 2 * PIECE - 1, [200, 507]],
    ] as const)
      for (let n = 0; n < 10; n++) {
        const conv = app.conversations!.create(f.users.owner.id);
        const ids = [crypto.randomUUID(), crypto.randomUUID()];
        v.fixed = Number.MAX_SAFE_INTEGER;
        for (const id of ids)
          await start(app, f.cookies.owner, conv.id, { uploadId: id, name: "a.m4a", bytes: 10_000 });
        v.fixed = undefined;
        v.base = base;
        const rs = await Promise.all(ids.map((id) => put(app, f.cookies.owner, conv.id, id, 1, p1)));
        expect([base, rs.map((r) => r.statusCode).sort()]).toEqual([base, want]);
        v.fixed = Number.MAX_SAFE_INTEGER;
        for (const id of ids) await cancel(app, f.cookies.owner, id);
        expect(app.bigUploads!.size).toBe(0);
      }
  });

  it("a write's news coming late (its bytes on the volume, its counting not yet): a piece arriving then waits for it — no room decision falls between; two that fit exactly are both taken", async () => {
    let dataDir = "";
    const v = volume(() => dataDir);
    let slow = false;
    const made = await newApp({
      free: () => v.free(),
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            const n = (await fh.write(buf, offset, length, position)).bytesWritten;
            if (slow) await sleep(300);
            return n;
          },
        },
      },
    });
    dataDir = made.dataDir;
    const { app, f } = made;
    const p1 = piecesOf(m4a(10_000))[0]!;
    for (let n = 0; n < 3; n++) {
      const conv = app.conversations!.create(f.users.owner.id);
      const ids = [crypto.randomUUID(), crypto.randomUUID()];
      v.fixed = Number.MAX_SAFE_INTEGER;
      for (const id of ids)
        await start(app, f.cookies.owner, conv.id, { uploadId: id, name: "a.m4a", bytes: 10_000 });
      v.fixed = undefined;
      v.base = 1000 + 2 * PIECE;
      // The first piece's bytes land; its counting waits (300 ms) — the second piece comes in then.
      slow = true;
      const a = put(app, f.cookies.owner, conv.id, ids[0]!, 1, p1);
      await vi.waitFor(() => expect(onDisk(dataDir)).toBe(PIECE));
      slow = false;
      const b = put(app, f.cookies.owner, conv.id, ids[1]!, 1, p1);
      expect([(await a).statusCode, (await b).statusCode]).toEqual([200, 200]);
      v.fixed = Number.MAX_SAFE_INTEGER;
      for (const id of ids) await cancel(app, f.cookies.owner, id);
    }
  });

  it("a piece cut off part way is cut back from the file before its room goes: sent again at the exact room it is taken, and the file stored is the one sent (SHA-256)", async () => {
    let dataDir = "";
    const v = volume(() => dataDir);
    const made = await newApp({ free: () => v.free() });
    dataDir = made.dataDir;
    const { app, f } = made;
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = m4a(2 * PIECE);
    const [p1, p2] = piecesOf(file);
    // Exactly the file over the margin.
    v.base = 1000 + 2 * PIECE;
    v.fixed = undefined;
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 2 * PIECE })).statusCode,
    ).toBe(201);
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!)).statusCode).toBe(200);
    // Piece 2: 1,000 bytes, then the client is gone.
    const body = new Readable({ read() {} });
    body.push(p2!.subarray(0, 1000));
    const cut = app.bigUploads!.piece({
      userId: f.users.owner.id,
      conversationId: conv.id,
      uploadId,
      seq: 2,
      declared: PIECE,
      sha: sha(p2!),
      body,
    });
    await vi.waitFor(() => expect(onDisk(dataDir)).toBe(PIECE + 1000));
    body.destroy();
    expect(await cut).toBe("aborted");
    // Back to what was taken.
    expect(onDisk(dataDir)).toBe(PIECE);
    const again = await put(app, f.cookies.owner, conv.id, uploadId, 2, p2!);
    expect([again.statusCode, again.json()]).toEqual([200, { received: 2 * PIECE }]);
    const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect(fin.statusCode).toBe(201);
    const row = app.files!.list(conv.id)[0]!;
    expect(row.sha256).toBe(sha(file));
    expect(sha(fs.readFileSync(app.files!.pathOf(row)))).toBe(sha(file));
  });

  it("the same piece sent again across the hour: never answered as taken (410) — and it is only hashed, nothing written", async () => {
    const clock = { t: 1_000_000 };
    let writes = 0;
    const { app, f } = await newApp({
      clock,
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            writes++;
            return (await fh.write(buf, offset, length, position)).bytesWritten;
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [p1] = piecesOf(m4a(10_000));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!);
    const written = writes;
    clock.t += 59 * 60_000;
    const { body, rest } = slowBody(p1!.subarray(0, 100));
    const pending = put(app, f.cookies.owner, conv.id, uploadId, 1, body, {
      sha: sha(p1!),
      headers: { "content-length": String(PIECE) },
    });
    await sleep(50);
    clock.t += 60_000 + 1000;
    rest(p1!.subarray(100));
    const r = await pending;
    expect([r.statusCode, r.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(writes).toBe(written);
  });
});

describe("review 3 — the memory's bound with three under way; the id given back on every exit", () => {
  it("the bound reached while three are under way: 429 `too_many_uploads` (that limit's own answer wins — spec ①), never taken, no line", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, log } = await newApp({
      clock,
      extra: { bigUploads: { limits: { ...LIMITS, endedPerUser: 4 } } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    // One end and three under way: the bound of 4.
    expect(
      (
        await start(app, f.cookies.owner, conv.id, {
          uploadId: crypto.randomUUID(),
          name: "a.m4a",
          bytes: 20_001,
        })
      ).statusCode,
    ).toBe(413);
    for (let k = 0; k < 3; k++)
      expect(
        (
          await start(app, f.cookies.owner, conv.id, {
            uploadId: crypto.randomUUID(),
            name: "a.m4a",
            bytes: 10_000,
          })
        ).statusCode,
      ).toBe(201);
    const lines = uploadedLines(log).length;
    const r = await start(app, f.cookies.owner, conv.id, {
      uploadId: crypto.randomUUID(),
      name: "a.m4a",
      bytes: 10_000,
    });
    expect([r.statusCode, r.json()]).toEqual([429, { error: "too_many_uploads" }]);
    expect(uploadedLines(log)).toHaveLength(lines);
  });

  it("the cancel's record unreadable once (the claim held): a file, a zip and a big start each give their id back (500, then the same id goes); a store read failing after a big start's claim too", async () => {
    let fail = false;
    const { app, f } = await newApp({
      extra: {
        files: {
          uploadFault: (step) => {
            if (fail && step === "cancel") {
              fail = false;
              throw Object.assign(new Error("injected"), { code: "SQLITE_BUSY" });
            }
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const post = (route: "files" | "zips", uploadId: string) =>
      app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/${route}`,
        headers: {
          ...WRITE,
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(route === "files" ? "메모.txt" : "묶음.zip"),
          "x-upload-id": uploadId,
        },
        payload:
          route === "files"
            ? Buffer.from("메모\n")
            : Buffer.concat([Buffer.from("PK\u0005\u0006", "latin1"), Buffer.alloc(18)]),
      });
    for (const route of ["files", "zips"] as const) {
      const uploadId = crypto.randomUUID();
      fail = true;
      expect([route, (await post(route, uploadId)).statusCode]).toEqual([route, 500]);
      // Given back: the same id goes (a file is stored; the empty zip is refused for its own reason — never 400).
      const again = await post(route, uploadId);
      expect([route, again.statusCode]).toEqual([route, route === "files" ? 201 : 422]);
    }
    const big = { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 10_000 };
    fail = true;
    expect((await start(app, f.cookies.owner, conv.id, big)).statusCode).toBe(500);
    expect((await start(app, f.cookies.owner, conv.id, big)).statusCode).toBe(201);
    // A store read failing after the claim (its id already stored?): given back as well.
    const later = { uploadId: crypto.randomUUID(), name: "a.m4a", bytes: 10_000 };
    vi.spyOn(app.files!, "uploadTaken").mockImplementationOnce(() => {
      throw Object.assign(new Error("injected"), { code: "SQLITE_BUSY" });
    });
    expect((await start(app, f.cookies.owner, conv.id, later)).statusCode).toBe(500);
    expect((await start(app, f.cookies.owner, conv.id, later)).statusCode).toBe(201);
  });

  it("an upload whose file cannot be removed as it ends: its id is given back all the same", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 10_000 });
    vi.spyOn(fs, "rmSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("injected"), { code: "EBUSY" });
    });
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect(app.bigUploads!.size).toBe(0);
    expect(app.files!.reserveUpload(f.users.owner.id, uploadId)).toBe(true);
    app.files!.releaseUpload(f.users.owner.id, uploadId);
  });
});

// ---- Review 4 of #376: the reviewers' reproductions (they failed on 20f3e57) ----

describe("review 4 — a piece sent again, a piece cut back, a body whose file cannot be made", () => {
  it("the last piece sent again (its answer lost) with the volume below the margin: 507 like a new piece — never 200 and a stored file", async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const { app, f, dataDir } = await newApp({ free: () => free });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [a, b] = piecesOf(m4a(2 * PIECE));
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId, name: "x.m4a", bytes: 2 * PIECE })).statusCode,
    ).toBe(201);
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, a!)).statusCode).toBe(200);
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 2, b!)).statusCode).toBe(200);
    free = 500;
    const again = await put(app, f.cookies.owner, conv.id, uploadId, 2, b!);
    expect([again.statusCode, again.json()]).toEqual([507, { error: "upload_disk_full" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    expect((await finish(app, f.cookies.owner, conv.id, uploadId)).statusCode).toBe(507);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("control: the next piece with the volume below the margin is 507", async () => {
    let free = Number.MAX_SAFE_INTEGER;
    const { app, f, dataDir } = await newApp({ free: () => free });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [a, b] = piecesOf(m4a(2 * PIECE));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "x.m4a", bytes: 2 * PIECE });
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, a!)).statusCode).toBe(200);
    free = 500;
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 2, b!)).statusCode).toBe(507);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it("a piece cut off whose cutting back fails: the upload ends (its file gone, the space free) — never 5,096 bytes left to make a fitting resend 507", async () => {
    let dataDir = "";
    const made = await newApp({
      free: () => 1000 + 2 * PIECE - onDisk(dataDir),
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            (fh as unknown as { truncate: () => Promise<void> }).truncate = async () => {
              throw Object.assign(new Error("injected"), { code: "EIO" });
            };
            return (await fh.write(buf, offset, length, position)).bytesWritten;
          },
        },
      },
    });
    dataDir = made.dataDir;
    const { app, f } = made;
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [a, b] = piecesOf(m4a(2 * PIECE));
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId, name: "x.m4a", bytes: 2 * PIECE })).statusCode,
    ).toBe(201);
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, a!)).statusCode).toBe(200);
    const { body } = slowBody(b!.subarray(0, 1000));
    const cut = app.bigUploads!.piece({
      userId: f.users.owner.id,
      conversationId: conv.id,
      uploadId,
      seq: 2,
      declared: PIECE,
      sha: sha(b!),
      body,
    });
    await vi.waitFor(() => expect(onDisk(dataDir)).toBe(PIECE + 1000));
    body.destroy();
    expect(await cut).toBe("aborted");
    expect(onDisk(dataDir)).toBe(0);
    expect(app.bigUploads!.size).toBe(0);
    const again = await put(app, f.cookies.owner, conv.id, uploadId, 2, b!);
    expect([again.statusCode, again.json()]).toEqual([500, { error: "upload_failed" }]);
  });

  it("a body whose temporary file cannot be made: the read ends at once (rejected) — not when the client sends more", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
    const dest = path.join(dir, "missing", "in.part");
    const src = new Readable({ read() {} });
    try {
      const job = receive(src, dest, 4096).then(
        () => "completed",
        () => "rejected",
      );
      const state = await Promise.race([job, sleep(300).then(() => "pending")]);
      expect(state).toBe("rejected");
    } finally {
      src.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- Review 5 of #376, unit U1 (plan units-3): a secret registered while the finish waits for the file-write lock ----

describe("U1 — a known secret in the name, by when it was registered: the finish", () => {
  // Looked at where the name is kept: the row `FileStore.add` returned and `files.name` as stored. The finish's answer
  // and the list mask the name again on the way out (`toUploadedFile`) — looked at too, but they cannot show what was
  // stored.
  const MARK = "U1NAMEMARK";
  async function withSecret() {
    const t = await newApp();
    const conv = t.app.conversations!.create(t.f.users.owner.id);
    const added = addedRows(t.app.files!);
    closers.push(added.restore);
    const secret = syntheticSecret();
    closers.push(() => knownSecrets.remove(secret));
    return { ...t, conv, added: added.rows, secret, name: `회의-${MARK}-${secret}.m4a`, file: m4a(10_000) };
  }
  /**
   * Masked in the stored row; in the row `add` returned and the answer too unless the secret came only after the row
   * went in (`returned: false` — the rescrub's then); in the list; and the log has no name at all.
   */
  async function expectMasked(
    t: Awaited<ReturnType<typeof withSecret>>,
    answer: Awaited<ReturnType<typeof finish>>,
    o: { returned: boolean },
  ) {
    expect(answer.statusCode, answer.body).toBe(201);
    const id = answer.json<UploadedFile>().id;
    expect(t.added.map((r) => r.id)).toEqual([id]);
    if (o.returned) expectMaskedName(t.added[0]?.name, t.secret, "the row add returned");
    expectMaskedName(storedName(t.db, id), t.secret, "the stored row");
    if (o.returned) expectMaskedName(answer.json<UploadedFile>().name, t.secret, "the answer");
    const listed = await t.app.inject({
      url: `/api/conversations/${t.conv.id}/files`,
      headers: { ...LOCAL, cookie: t.f.cookies.owner },
    });
    expectMaskedName(listed.json<{ items: UploadedFile[] }>().items[0]?.name, t.secret, "the list");
    const log = JSON.stringify(t.log);
    expect.soft(log, "the log").not.toContain(MARK);
    expect.soft(log, "the log").not.toContain(t.secret);
  }

  it("registered while the finish waits for the file-write lock (a backup holds it): masked in the row add returned and the stored row", async () => {
    const t = await withSecret();
    const uploadId = crypto.randomUUID();
    const s = await start(t.app, t.f.cookies.owner, t.conv.id, {
      uploadId,
      name: t.name,
      bytes: t.file.length,
    });
    expect(s.statusCode, s.body).toBe(201);
    for (const [k, p] of piecesOf(t.file).entries())
      expect((await put(t.app, t.f.cookies.owner, t.conv.id, uploadId, k + 1, p)).statusCode).toBe(200);
    // 1. A backup holds the file-write lock.
    const lock = holdLock(t.app);
    const waiting = lockWaiters(t.app.fileWrites);
    // 2. The finish — the secret in its name not registered yet.
    const answer = finish(t.app, t.f.cookies.owner, t.conv.id, uploadId);
    // 3. Its store waits for the lock: the lock's own list, read only.
    await vi.waitFor(() => expect(lockWaiters(t.app.fileWrites)).toBe(waiting + 1), { timeout: 5000 });
    // 4. Registered the usual way (not `fresh`): a rescrub of the stored rows is scheduled.
    knownSecrets.add(t.secret);
    // 5. That rescrub is over — it ran while the row was not in yet.
    await t.app.storedRescrub!.idle();
    // 6. The backup lets go.
    await lock.release();
    // 7. Looked at as soon as the answer is in: nothing else is waited for.
    await expectMasked(t, await answer, { returned: true });
  });

  it.each(["before the start", "while a piece comes in", "after its row went in"] as const)(
    "registered %s: masked where the name is kept (controls; after the row went in, the rescrub masks it)",
    async (when) => {
      const t = await withSecret();
      if (when === "before the start") knownSecrets.add(t.secret);
      const uploadId = crypto.randomUUID();
      const s = await start(t.app, t.f.cookies.owner, t.conv.id, {
        uploadId,
        name: t.name,
        bytes: t.file.length,
      });
      expect(s.statusCode, s.body).toBe(201);
      const [first, ...others] = piecesOf(t.file);
      const { body, rest } = slowBody(first!.subarray(0, 100));
      const piece = put(t.app, t.f.cookies.owner, t.conv.id, uploadId, 1, body, {
        sha: sha(first!),
        headers: { "content-length": String(first!.length) },
      });
      if (when === "while a piece comes in") {
        // Its first bytes written in place.
        await vi.waitFor(() => expect(onDisk(t.dataDir)).toBe(100), { timeout: 5000 });
        knownSecrets.add(t.secret);
      }
      rest(first!.subarray(100));
      expect((await piece).statusCode).toBe(200);
      for (const [k, p] of others.entries())
        expect((await put(t.app, t.f.cookies.owner, t.conv.id, uploadId, k + 2, p)).statusCode).toBe(200);
      const answer = await finish(t.app, t.f.cookies.owner, t.conv.id, uploadId);
      if (when === "after its row went in") {
        expect(answer.statusCode, answer.body).toBe(201);
        knownSecrets.add(t.secret);
        await t.app.storedRescrub!.idle();
      }
      await expectMasked(t, answer, { returned: when !== "after its row went in" });
    },
  );
});

describe("U1 review — a name cut to its 200 characters, and bidi controls: the finish", () => {
  // Looked at where the name is kept (the row `FileStore.add` returned, `files.name` as stored) and where it is shown
  // (the finish's answer, the list): exactly the name expected — not one character of the secret left anywhere.
  async function withApp() {
    const t = await newApp();
    const conv = t.app.conversations!.create(t.f.users.owner.id);
    const added = addedRows(t.app.files!);
    closers.push(added.restore);
    return { ...t, conv, added: added.rows, file: m4a(10_000) };
  }
  /** Started under `name`, every piece in: its upload id. */
  async function allIn(t: Awaited<ReturnType<typeof withApp>>, name: string) {
    const uploadId = crypto.randomUUID();
    const s = await start(t.app, t.f.cookies.owner, t.conv.id, { uploadId, name, bytes: t.file.length });
    expect(s.statusCode, s.body).toBe(201);
    for (const [k, p] of piecesOf(t.file).entries())
      expect((await put(t.app, t.f.cookies.owner, t.conv.id, uploadId, k + 1, p)).statusCode).toBe(200);
    return uploadId;
  }
  async function expectName(
    t: Awaited<ReturnType<typeof withApp>>,
    answer: Awaited<ReturnType<typeof finish>>,
    want: string,
  ) {
    expect(answer.statusCode, answer.body).toBe(201);
    const id = answer.json<UploadedFile>().id;
    expect(t.added.map((r) => r.id)).toEqual([id]);
    expect.soft(t.added[0]?.name, "the row add returned").toBe(want);
    expect.soft(storedName(t.db, id), "the stored row").toBe(want);
    expect.soft(answer.json<UploadedFile>().name, "the answer").toBe(want);
    const listed = await t.app.inject({
      url: `/api/conversations/${t.conv.id}/files`,
      headers: { ...LOCAL, cookie: t.f.cookies.owner },
    });
    expect.soft(listed.json<{ items: UploadedFile[] }>().items[0]?.name, "the list").toBe(want);
  }

  it.each(["before the start", "while the finish waits for the file-write lock"] as const)(
    "a known secret across the cut, registered %s: none of it is left — the whole name is masked before it is cut",
    async (when) => {
      const t = await withApp();
      const secret = syntheticSecret();
      closers.push(() => knownSecrets.remove(secret));
      const name = acrossTheCut(secret, ".m4a");
      expect(Array.from(name)).toHaveLength(FILE_LIMITS.nameChars + 1);
      if (when === "before the start") knownSecrets.add(secret);
      const uploadId = await allIn(t, name);
      // U1's order: a backup holds the lock, the finish waits, the secret is registered the usual way, its rescrub
      // ends, the backup lets go.
      const lock = when === "before the start" ? undefined : holdLock(t.app);
      const waiting = lockWaiters(t.app.fileWrites);
      const finishing = finish(t.app, t.f.cookies.owner, t.conv.id, uploadId);
      if (lock) {
        await vi.waitFor(() => expect(lockWaiters(t.app.fileWrites)).toBe(waiting + 1), { timeout: 5000 });
        knownSecrets.add(secret);
        await t.app.storedRescrub!.idle();
        await lock.release();
      }
      // The `가`s, the placeholder, the extension: shorter than the limit once masked — nothing is cut.
      await expectName(t, await finishing, name.replace(secret, KNOWN_PLACEHOLDER));
      // What a cut made before the mask kept: not in the log either.
      expect.soft(JSON.stringify(t.log), "the log").not.toContain(secret.slice(0, -1));
    },
  );

  it(`a known secret across the cut that a cut made first would leave only ${TAIL_MIN - 1} characters of — too few for the name rule to find: masked before the cut, none of it left`, async () => {
    // The name as cut is masked again by the name's rule, which finds a secret's start before the extension from
    // `TAIL_MIN` characters on: with 44 kept the cases above pass even if the cut came first — this one does not.
    const t = await withApp();
    const secret = syntheticSecret();
    closers.push(() => knownSecrets.remove(secret));
    knownSecrets.add(secret);
    const lead = "가".repeat(FILE_LIMITS.nameChars - ".m4a".length - (TAIL_MIN - 1));
    const name = `${lead}${secret}.m4a`;
    expect(Array.from(name).length).toBeGreaterThan(FILE_LIMITS.nameChars);
    const uploadId = await allIn(t, name);
    await expectName(
      t,
      await finish(t.app, t.f.cookies.owner, t.conv.id, uploadId),
      `${lead}${KNOWN_PLACEHOLDER}.m4a`,
    );
  });

  it("bidi controls: every Bidi_Control character (U+061C ALM too) is dropped where the name is kept and shown", async () => {
    const t = await withApp();
    const uploadId = await allIn(t, `폴더/2시간${BIDI_CONTROLS.join("")} 녹음.m4a`);
    await expectName(t, await finish(t.app, t.f.cookies.owner, t.conv.id, uploadId), "2시간 녹음.m4a");
  });

  it.each(["/", "\\", "\u0001"])(
    "a value whose shape cleaning a name changes (%j in it, #406): none of it in the row, the finish's answer, the list or the finish asked again",
    async (odd) => {
      const t = await withApp();
      const secret = `${syntheticSecret()}${odd}${syntheticSecret()}`;
      closers.push(() => knownSecrets.remove(secret));
      knownSecrets.add(secret, { fresh: true });
      const uploadId = await allIn(t, `회의-${secret}.m4a`);
      const answer = await finish(t.app, t.f.cookies.owner, t.conv.id, uploadId);
      await expectName(t, answer, `회의-${KNOWN_PLACEHOLDER}.m4a`);
      const again = await finish(t.app, t.f.cookies.owner, t.conv.id, uploadId);
      expect(again.statusCode).toBe(200);
      const names = [answer, again].map((r) => r.json<UploadedFile>().name);
      expect([...names, storedName(t.db, t.added[0]!.id)!].map((n) => holdsPart(n, secret))).toEqual([
        false,
        false,
        false,
      ]);
    },
  );

  it("a known secret across the cut, registered after its row went in: the rescrub masks what the cut kept — none of it in the stored row or the list", async () => {
    const t = await withApp();
    const secret = syntheticSecret();
    closers.push(() => knownSecrets.remove(secret));
    const name = acrossTheCut(secret, ".m4a");
    const answer = await finish(t.app, t.f.cookies.owner, t.conv.id, await allIn(t, name));
    expect(answer.statusCode, answer.body).toBe(201);
    const id = answer.json<UploadedFile>().id;
    // Not known at the finish: cut as it came, all of the secret but its last character kept before the extension.
    expect(storedName(t.db, id)).toBe(name.replace(secret, secret.slice(0, -1)));
    knownSecrets.add(secret);
    await t.app.storedRescrub!.idle();
    const want = name.replace(secret, KNOWN_PLACEHOLDER);
    expect.soft(storedName(t.db, id), "the stored row").toBe(want);
    const listed = await t.app.inject({
      url: `/api/conversations/${t.conv.id}/files`,
      headers: { ...LOCAL, cookie: t.f.cookies.owner },
    });
    const shown = listed.json<{ items: UploadedFile[] }>().items.find((f) => f.id === id)?.name;
    expect.soft(shown, "the list").toBe(want);
    expect.soft(JSON.stringify(t.log), "the log").not.toContain(secret.slice(0, -1));
  });
});

// ---- #376 unit U2 (plan units-5): one verdict after every wait — ended, past its time (410), room (507) ----

/**
 * Calls of the service's room order (`space`, private), counted — the method itself left as it is. A request that
 * called it while another's write holds the order is waiting there (U2: a clock moved, or a cancel, only after that).
 */
function spaceCalls(app: App) {
  const bu = app.bigUploads as unknown as { space: (fn: () => unknown) => Promise<unknown> };
  const own = bu.space.bind(bu);
  const calls = { n: 0, own };
  vi.spyOn(bu, "space").mockImplementation((fn) => {
    calls.n++;
    return own(fn);
  });
  return calls;
}

/**
 * A `writeAt` that, once armed, holds the next write (inside `space`, so the room order waits behind it) until
 * `release`; the position of every write is kept (a piece's writes start at `pieceBytes × (seq − 1)`).
 */
function writeGate() {
  const positions: number[] = [];
  let armed: { holds: () => void; go: Promise<void> } | undefined;
  let go = () => {};
  const writeAt: WriteAt = async (fh, buf, offset, length, position) => {
    positions.push(position);
    const a = armed;
    if (a) {
      armed = undefined;
      a.holds();
      await a.go;
    }
    return (await fh.write(buf, offset, length, position)).bytesWritten;
  };
  return {
    writeAt,
    positions,
    /** Resolves once the next write holds. */
    arm(): Promise<void> {
      let holds!: () => void;
      const there = new Promise<void>((r) => (holds = r));
      armed = { holds, go: new Promise<void>((r) => (go = r)) };
      return there;
    },
    release: () => go(),
  };
}

describe("U2 — one verdict after every wait: ended, then past its time (410), then room (507)", () => {
  /** Upload A with piece 1 in (or both), 59 minutes on; upload B started then — its piece 1's write held in `space`. */
  async function aWaitsBehindB(o: { bothIn: boolean }) {
    const clock = { t: 1_000_000 };
    let free = Number.MAX_SAFE_INTEGER;
    const gate = writeGate();
    const t = await newApp({ clock, free: () => free, extra: { bigUploads: { writeAt: gate.writeAt } } });
    const { app, f } = t;
    const conv = app.conversations!.create(f.users.owner.id);
    const a = crypto.randomUUID();
    const pieces = piecesOf(m4a(2 * PIECE, 9));
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId: a, name: "a.m4a", bytes: 2 * PIECE }))
        .statusCode,
    ).toBe(201);
    expect((await put(app, f.cookies.owner, conv.id, a, 1, pieces[0]!)).statusCode).toBe(200);
    if (o.bothIn) expect((await put(app, f.cookies.owner, conv.id, a, 2, pieces[1]!)).statusCode).toBe(200);
    clock.t += 59 * 60_000;
    const b = crypto.randomUUID();
    expect(
      (await start(app, f.cookies.owner, conv.id, { uploadId: b, name: "b.m4a", bytes: 2 * PIECE }))
        .statusCode,
    ).toBe(201);
    const holds = gate.arm();
    const bPiece = put(app, f.cookies.owner, conv.id, b, 1, piecesOf(m4a(2 * PIECE))[0]!);
    await holds;
    const calls = spaceCalls(app);
    return {
      ...t,
      conv,
      clock,
      gate,
      calls,
      a,
      pieces,
      setFree: (n: number) => (free = n),
      bPiece,
      /** A's writes: piece 2's positions (B's piece 1 writes below `PIECE`). */
      aWrites: () => gate.positions.filter((p) => p >= PIECE).length,
    };
  }

  it.each(["past the hour after its last piece", "within its time (control)"] as const)(
    "a piece sent again waits for another upload's write (`space`), %s: past it 410 and the upload ends (it was 200), within it 200",
    async (when) => {
      const t = await aWaitsBehindB({ bothIn: true });
      const again = put(t.app, t.f.cookies.owner, t.conv.id, t.a, 2, t.pieces[1]!);
      // It is in the room order, waiting behind B's write — only then does the time go on.
      await vi.waitFor(() => expect(t.calls.n).toBe(1), { timeout: 5000 });
      if (when === "past the hour after its last piece") t.clock.t += 2 * 60_000;
      t.gate.release();
      const r = await again;
      expect((await t.bPiece).statusCode).toBe(200);
      if (when === "within its time (control)") {
        expect([r.statusCode, r.json()]).toEqual([200, { received: 2 * PIECE }]);
        expect(t.app.bigUploads!.size).toBe(2);
        return;
      }
      expect([r.statusCode, r.json()]).toEqual([410, { error: "upload_expired" }]);
      // Ended: its file gone, a later request answered how it ended.
      expect(bigFiles(t.dataDir)).toHaveLength(1);
      expect(t.app.bigUploads!.size).toBe(1);
      const fin = await finish(t.app, t.f.cookies.owner, t.conv.id, t.a);
      expect([fin.statusCode, fin.json()]).toEqual([410, { error: "upload_expired" }]);
      expect(t.app.files!.list(t.conv.id)).toEqual([]);
    },
  );

  it("a piece sent again, cancelled while it waits for another upload's write (`space`): 409 upload_cancelled (it was 200) — the upload ended", async () => {
    const t = await aWaitsBehindB({ bothIn: true });
    const again = put(t.app, t.f.cookies.owner, t.conv.id, t.a, 2, t.pieces[1]!);
    // It is in the room order, waiting behind B's write — only then is it cancelled.
    await vi.waitFor(() => expect(t.calls.n).toBe(1), { timeout: 5000 });
    expect((await cancel(t.app, t.f.cookies.owner, t.a)).statusCode).toBe(200);
    t.gate.release();
    const r = await again;
    expect((await t.bPiece).statusCode).toBe(200);
    expect([r.statusCode, r.json()]).toEqual([409, { error: "upload_cancelled" }]);
    // A's file gone (B's only left); a later request answered how it ended.
    expect(bigFiles(t.dataDir)).toHaveLength(1);
    expect(t.app.bigUploads!.size).toBe(1);
    const fin = await finish(t.app, t.f.cookies.owner, t.conv.id, t.a);
    expect([fin.statusCode, fin.json()]).toEqual([409, { error: "upload_cancelled" }]);
    expect(t.app.files!.list(t.conv.id)).toEqual([]);
  });

  it("a piece sent again with other bytes (their own hash right) that comes in past the hour: 410, not 409 upload_piece_conflict", async () => {
    const clock = { t: 1_000_000 };
    const { app, f, dataDir } = await newApp({ clock });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [p1, p2] = piecesOf(m4a(2 * PIECE));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 2 * PIECE });
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!)).statusCode).toBe(200);
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 2, p2!)).statusCode).toBe(200);
    clock.t += 59 * 60_000;
    const other = Buffer.from(p2!);
    other[PIECE - 1]! ^= 0xff;
    // Past the request's first look (the cancel's record, its time) before the time goes on.
    const looked = vi.spyOn(app.files!, "isCancelled");
    const { body, rest } = slowBody(other.subarray(0, 100));
    const again = put(app, f.cookies.owner, conv.id, uploadId, 2, body, {
      sha: sha(other),
      headers: { "content-length": String(PIECE) },
    });
    await vi.waitFor(() => expect(looked).toHaveBeenCalled(), { timeout: 5000 });
    clock.t += 2 * 60_000;
    rest(other.subarray(100));
    const r = await again;
    expect([r.statusCode, r.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(bigFiles(dataDir)).toEqual([]);
  });

  it.each([
    ["(a) past the hour, the volume short", { late: true, short: true, want: [410, "upload_expired"] }],
    ["(b) past the hour, room enough", { late: true, short: false, want: [410, "upload_expired"] }],
    [
      "(c) within its time, the volume short (control)",
      { late: false, short: true, want: [507, "upload_disk_full"] },
    ],
    [
      "(d) cancelled while it waits (control)",
      { late: false, short: false, want: [409, "upload_cancelled"] },
    ],
  ] as const)(
    "a new piece's first hold of room, waiting for another upload's write (`space`): %s — and nothing of it written",
    async (name, c) => {
      const t = await aWaitsBehindB({ bothIn: false });
      const next = put(t.app, t.f.cookies.owner, t.conv.id, t.a, 2, t.pieces[1]!);
      await vi.waitFor(() => expect(t.calls.n).toBe(1), { timeout: 5000 });
      if (c.late) t.clock.t += 2 * 60_000;
      if (c.short) t.setFree(0);
      if (name.startsWith("(d)")) expect((await cancel(t.app, t.f.cookies.owner, t.a)).statusCode).toBe(200);
      t.gate.release();
      const r = await next;
      await t.bPiece;
      expect([name, r.statusCode, r.json()]).toEqual([name, c.want[0], { error: c.want[1] }]);
      // Refused at the hold: not one byte of piece 2 reached A's file.
      expect([name, t.aWrites()]).toEqual([name, 0]);
      const fin = await finish(t.app, t.f.cookies.owner, t.conv.id, t.a);
      expect([name, fin.statusCode, fin.json()]).toEqual([name, c.want[0], { error: c.want[1] }]);
      expect(t.app.files!.list(t.conv.id)).toEqual([]);
    },
  );

  it("a new piece written in place across the hour while the volume fills: 410, past its time first (it was 507)", async () => {
    const clock = { t: 1_000_000 };
    let free = Number.MAX_SAFE_INTEGER;
    let during: (() => void) | undefined;
    const { app, f, dataDir } = await newApp({
      clock,
      free: () => free,
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            during?.();
            return (await fh.write(buf, offset, length, position)).bytesWritten;
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [p1, p2] = piecesOf(m4a(2 * PIECE));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 2 * PIECE });
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!)).statusCode).toBe(200);
    clock.t += 60 * 60_000 - 1;
    during = () => {
      clock.t += 2;
      free = 0;
      during = undefined;
    };
    const r = await put(app, f.cookies.owner, conv.id, uploadId, 2, p2!);
    expect([r.statusCode, r.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    expect(app.bigUploads!.size).toBe(0);
  });

  it("a new piece all written, its last verdict waiting in the room order (`space`) while the hour passes: 410 — never taken, nothing of it left (review: the verdict before the wait went unseen)", async () => {
    const clock = { t: 1_000_000 };
    let lastWrite: (() => void) | undefined;
    const { app, f, dataDir } = await newApp({
      clock,
      extra: {
        bigUploads: {
          writeAt: async (fh, buf, offset, length, position) => {
            const n = (await fh.write(buf, offset, length, position)).bytesWritten;
            // Piece 2's last chunk (it ends at 2 × PIECE), still inside its own step of the room order.
            if (position + n === 2 * PIECE) lastWrite?.();
            return n;
          },
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [p1, p2] = piecesOf(m4a(2 * PIECE));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 2 * PIECE });
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!)).statusCode).toBe(200);
    clock.t += 59 * 60_000;
    const calls = spaceCalls(app);
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    let behind = 0;
    lastWrite = () => {
      lastWrite = undefined;
      // Another step queued in the room order right after the piece's last write: its last verdict waits behind it.
      void calls.own(() => held);
      behind = calls.n;
    };
    const pending = put(app, f.cookies.owner, conv.id, uploadId, 2, p2!);
    // All of it written (and synced); its last verdict is in the room order, behind the one held.
    await vi.waitFor(
      () => {
        expect(behind).toBeGreaterThan(0);
        expect(calls.n).toBe(behind + 1);
      },
      { timeout: 5000 },
    );
    clock.t += 2 * 60_000;
    free();
    const r = await pending;
    expect([r.statusCode, r.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    expect(app.bigUploads!.size).toBe(0);
    const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([fin.statusCode, fin.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("a piece taken, then waiting to let its room go while 6 hours since the start pass: that piece is 200, the next request 410", async () => {
    const clock = { t: 1_000_000 };
    let onFree: (() => void) | undefined;
    let frees = 0;
    const { app, f, dataDir } = await newApp({
      clock,
      free: () => {
        frees++;
        onFree?.();
        return Number.MAX_SAFE_INTEGER;
      },
      // The hour after the last piece out of the way: only the 6 hours since the start.
      extra: { bigUploads: { limits: { ...LIMITS, idleMs: 7 * 60 * 60_000 } } },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const [p1, p2] = piecesOf(m4a(2 * PIECE));
    await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: 2 * PIECE });
    expect((await put(app, f.cookies.owner, conv.id, uploadId, 1, p1!)).statusCode).toBe(200);
    clock.t += 6 * 60 * 60_000 - 30 * 60_000;
    const calls = spaceCalls(app);
    // The piece's second look at the volume (once it is in, the one that takes it): another step queued in the room
    // order right then — so the piece's own last step (letting its room go) waits behind it.
    let free!: () => void;
    const held = new Promise<void>((r) => (free = r));
    let queued!: () => void;
    const there = new Promise<void>((r) => (queued = r));
    let behind = 0;
    const startAt = frees;
    onFree = () => {
      if (frees !== startAt + 2) return;
      onFree = undefined;
      void calls.own(() => held);
      behind = calls.n;
      queued();
    };
    const pending = put(app, f.cookies.owner, conv.id, uploadId, 2, p2!);
    await there;
    // Taken; its last step is in the room order, behind the one held.
    await vi.waitFor(() => expect(calls.n).toBe(behind + 1), { timeout: 5000 });
    clock.t += 31 * 60_000;
    free();
    const r = await pending;
    expect([r.statusCode, r.json()]).toEqual([200, { received: 2 * PIECE }]);
    const fin = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect([fin.statusCode, fin.json()]).toEqual([410, { error: "upload_expired" }]);
    expect(bigFiles(dataDir)).toEqual([]);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it.each(["past its time", "within its time", "cancelled"] as const)(
    "the finish waiting for the file-write lock (seen in the lock's list), %s: 410 / 201 / 409 — nothing left over",
    async (when) => {
      const clock = { t: 1_000_000 };
      const { app, f, dataDir } = await newApp({ clock });
      const conv = app.conversations!.create(f.users.owner.id);
      const uploadId = crypto.randomUUID();
      const file = m4a(10_000);
      await start(app, f.cookies.owner, conv.id, { uploadId, name: "a.m4a", bytes: file.length });
      for (const [k, p] of piecesOf(file).entries())
        expect((await put(app, f.cookies.owner, conv.id, uploadId, k + 1, p)).statusCode).toBe(200);
      clock.t += 59 * 60_000;
      const lock = holdLock(app);
      const waiting = lockWaiters(app.fileWrites);
      const fin = finish(app, f.cookies.owner, conv.id, uploadId);
      await vi.waitFor(() => expect(lockWaiters(app.fileWrites)).toBe(waiting + 1), { timeout: 5000 });
      let cancelled: ReturnType<typeof cancel> | undefined;
      if (when === "past its time") clock.t += 2 * 60_000;
      if (when === "cancelled") {
        cancelled = cancel(app, f.cookies.owner, uploadId);
        // Ended at once, before the cancel's route waits for the lock in its turn.
        await vi.waitFor(() => expect(app.bigUploads!.size).toBe(0), { timeout: 5000 });
      }
      await lock.release();
      const r = await fin;
      if (cancelled) await cancelled;
      expect(bigFiles(dataDir)).toEqual([]);
      expect(app.bigUploads!.size).toBe(0);
      if (when === "within its time") {
        expect(r.statusCode, r.body).toBe(201);
        expect(app.files!.list(conv.id).map((x) => x.id)).toEqual([r.json<UploadedFile>().id]);
        return;
      }
      expect([r.statusCode, r.json()]).toEqual(
        when === "past its time" ? [410, { error: "upload_expired" }] : [409, { error: "upload_cancelled" }],
      );
      expect(app.files!.list(conv.id)).toEqual([]);
    },
  );

  it("a stored finish asked again (200): its name is the list's — masked by a value known only now (`fresh`: no rescrub), the stored row as it was", async () => {
    const { app, f, db } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const secret = syntheticSecret();
    closers.push(() => knownSecrets.remove(secret));
    const name = `회의-${secret}.m4a`;
    const { uploadId, answer } = await sendAll(app, f.cookies.owner, conv.id, m4a(10_000), name);
    expect(answer.statusCode, answer.body).toBe(201);
    const id = answer.json<UploadedFile>().id;
    knownSecrets.add(secret, { fresh: true });
    const again = await finish(app, f.cookies.owner, conv.id, uploadId);
    expect(again.statusCode, again.body).toBe(200);
    const want = name.replace(secret, KNOWN_PLACEHOLDER);
    expect.soft(again.json<UploadedFile>().name, "the 200 answer").toBe(want);
    const listed = await app.inject({
      url: `/api/conversations/${conv.id}/files`,
      headers: { ...LOCAL, cookie: f.cookies.owner },
    });
    expect
      .soft(listed.json<{ items: UploadedFile[] }>().items.find((x) => x.id === id)?.name, "the list")
      .toBe(want);
    expect.soft(storedName(db, id), "the stored row").toBe(name);
  });
});
