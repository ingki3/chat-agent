import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import zlib from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, FILE_LIMITS, parseCellRef, type UploadedFile, type ZipSkipped } from "@agentlee/shared";
import { run as unzip } from "../extract/unzip.mjs";
import { run as extractRun } from "../extract/worker.mjs";
import { openZip } from "../extract/zip.mjs";
import { decodeCp949, entryName, isQuietEntry } from "../extract/zip-names.mjs";
import { buildApp, type BuildOptions } from "../src/app.js";
import { initStorage } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { inProcessDocRunner } from "../src/docgen/runner.js";
import { ZIP_CODES } from "../src/files/routes.js";
import {
  entryVerdict,
  inProcessUnzipper,
  readUnzipAnswer,
  sandboxedUnzipper,
  unzipRunOptions,
  ZIP_INTAKE,
  ZipIntake,
  zipErrorOf,
  zipFileNames,
  type UnzipJob,
  type UnzipResult,
  type UnzipRunner,
} from "../src/files/zip.js";
import type { RunResult } from "../src/isolation/sandbox.js";
import { ZIP_CODES as LOGGABLE_ZIP_CODES } from "../src/observability/policy.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { storagePaths } from "../src/storage/paths.js";
import { UPLOAD_TAKEN_SQL } from "../src/files/store.js";
import { adts } from "./helpers/adts.js";
import { createFamily, shareWithShared } from "./helpers/permission-matrix.js";

/**
 * Zips (#372, spec v3 C7–C12): a zip is unpacked by the server — in the sandbox in production, here by the same worker
 * in this process (`ISOLATION_IN_PROCESS_FOR_TESTS`, as on the CI; the sandboxed run has its own test, macOS only) —
 * and each entry of a kind the app takes becomes a file of the conversation, all of them or none. The ordinary zips
 * come from a standard tool (fixtures/zip, made by make-fixtures.py with Python's `zipfile`); the hostile ones are
 * written byte by byte here.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

const FIX = path.resolve(import.meta.dirname, "../../../fixtures/zip");
const EXTRACT_FIX = path.resolve(import.meta.dirname, "../../../fixtures/extract");
const XLSX_FIX = path.resolve(import.meta.dirname, "../../../fixtures/xlsx");

/** An archive's entries (name, inflated bytes) by the shared reader. */
function openZipForTest(buf: Buffer): { name: string; data: Buffer }[] {
  const z = openZip(buf);
  return z.names.map((name: string) => ({ name, data: z.read(name) as Buffer }));
}
const fixture = (name: string) => fs.readFileSync(path.join(FIX, name));
const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const MB = 1024 * 1024;
const PDF = Buffer.from("%PDF-1.7\n1 0 obj <<>> endobj\n%%EOF\n");
const text = (s: string) => Buffer.from(`${s}\n`);
const sha = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");
const chars = (s: string) => Array.from(s).length;

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-zip-")));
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

async function newApp(extra: Partial<BuildOptions> = {}) {
  const dataDir = path.join(tmp(), "data");
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: dataDir,
    MASTER_KEY_PATH: path.join(path.dirname(dataDir), "keys", "master.key"),
    // The extractor and the zip worker in this process (the CI has no sandbox); the sandboxed run is tested below.
    ISOLATION_IN_PROCESS_FOR_TESTS: "1",
  });
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime());
  const log = logCapture();
  const db = createTestDb();
  const app = await buildApp(config, { db, runtimes, logStream: log.stream, ...extra });
  closers.push(() => app.close());
  const f = await createFamily(app);
  return { app, f, dataDir, log: log.lines, db };
}

function postZip(
  app: App,
  cookie: string,
  conversationId: string,
  body: Buffer,
  o: { name?: string; uploadId?: string } = {},
) {
  return app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/zips`,
    headers: {
      ...WRITE,
      cookie,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(o.name ?? "묶음.zip"),
      "x-upload-id": o.uploadId ?? crypto.randomUUID(),
    },
    payload: body,
  });
}

function upload(app: App, cookie: string, conversationId: string, name: string, body: Buffer) {
  return app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/files`,
    headers: {
      ...WRITE,
      cookie,
      "content-type": "application/octet-stream",
      "x-file-name": encodeURIComponent(name),
      "x-upload-id": crypto.randomUUID(),
    },
    payload: body,
  });
}

const cancel = (app: App, cookie: string, uploadId: string) =>
  app.inject({ method: "DELETE", url: `/api/uploads/${uploadId}`, headers: { ...WRITE, cookie } });

async function listed(app: App, cookie: string, conversationId: string) {
  const r = await app.inject({
    method: "GET",
    url: `/api/conversations/${conversationId}/files`,
    headers: { ...LOCAL, cookie },
  });
  return r.json<{ items: UploadedFile[] }>().items;
}

type ZipAnswer = { files: UploadedFile[]; skipped: ZipSkipped[] };

/** Working folders left under the zip scratch root (none once a zip is done, whatever its outcome). */
function workFolders(dataDir: string): string[] {
  const root = storagePaths(dataDir).zipScratch;
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

/** Files of a conversation on disk. */
function storedFiles(app: App, userId: string, conversationId: string): string[] {
  const dir = app.files!.storeDir(userId, conversationId);
  return dir && fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

/** Posts each zip to a fresh conversation: the answer's code — and nothing stored, no work folder left. */
async function refusedAs(cases: [string, Buffer][]) {
  const { app, f, dataDir } = await newApp();
  const out: Record<string, string> = {};
  for (const [what, body] of cases) {
    const conv = app.conversations!.create(f.users.owner.id);
    const r = await postZip(app, f.cookies.owner, conv.id, body);
    out[what] = `${r.statusCode} ${r.json<{ error: string }>().error}`;
    expect(app.files!.list(conv.id), what).toEqual([]);
    expect(storedFiles(app, f.users.owner.id, conv.id), what).toEqual([]);
  }
  expect(workFolders(dataDir)).toEqual([]);
  return out;
}

/** An archive's end record (the last one). */
const endRecordOf = (buf: Buffer) => buf.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));

/**
 * A standard tool's archive with a ZIP64 end record and its locator put between its directory and its end record, as
 * Python's zipfile writes them once an archive needs them (its end record keeping the plain values) — the locator
 * saying where the record is, or `pointsAt` (review 3).
 */
function withZip64Records(buf: Buffer, pointsAt?: (record: number) => number): Buffer {
  const eocd = endRecordOf(buf);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const record = Buffer.alloc(56);
  record.writeUInt32LE(0x06064b50, 0);
  record.writeBigUInt64LE(44n, 4);
  record.writeUInt16LE(45, 12);
  record.writeUInt16LE(45, 14);
  record.writeBigUInt64LE(BigInt(count), 24);
  record.writeBigUInt64LE(BigInt(count), 32);
  record.writeBigUInt64LE(BigInt(cdSize), 40);
  record.writeBigUInt64LE(BigInt(cdOffset), 48);
  const locator = Buffer.alloc(20);
  locator.writeUInt32LE(0x07064b50, 0);
  locator.writeBigUInt64LE(BigInt(pointsAt ? pointsAt(eocd) : eocd), 8);
  locator.writeUInt32LE(1, 16);
  return Buffer.concat([buf.subarray(0, eocd), record, locator, buf.subarray(eocd)]);
}

/** An archive with `comment` as its archive comment (the end record's), in place of what it had. */
function withArchiveComment(buf: Buffer, comment: Buffer): Buffer {
  const eocd = endRecordOf(buf);
  const record = Buffer.from(buf.subarray(eocd, eocd + 22));
  record.writeUInt16LE(comment.length, 20);
  return Buffer.concat([buf.subarray(0, eocd), record, comment]);
}

// ---- Zips written byte by byte ----

type Entry = {
  /** A string is written as UTF-8; a buffer is the name's own bytes. */
  name: string | Buffer;
  data?: Buffer;
  /** The bytes written as its data, as they are (deflated already, say) — with `usize` and `crc` to say of them. */
  body?: Buffer;
  /** Bit 11 (UTF-8 names): set unless false. */
  utf8?: boolean;
  /** 8 deflate (default), 0 stored, anything else as it is. */
  method?: number;
  flags?: number;
  /** What the headers claim, when not the truth. */
  usize?: number;
  csize?: number;
  crc?: number;
  /** Extra fields: the central entry's, the local header's. */
  extra?: Buffer;
  localExtra?: Buffer;
  /** What the local header says of both sizes (by default what the central entry says). */
  localSizes?: number;
  /** The disk the central entry says the entry starts on. */
  diskStart?: number;
  /** Where the central entry says its local header is (by default where it is). */
  localAt?: number;
};

/** A ZIP64 extended information extra field (id 1) with two 8-byte sizes. */
const ZIP64_FIELD = Buffer.concat([Buffer.from([0x01, 0x00, 0x10, 0x00]), Buffer.alloc(16)]);

function makeZip(
  entries: readonly Entry[],
  end: {
    disk?: number;
    count?: number;
    /** The directory size the end record declares, from the real one. */
    cdSize?: (actual: number) => number;
    /** The comment length the end record declares (no comment is written). */
    comment?: number;
    /**
     * A ZIP64 end of central directory record and its locator between the directory and the end record — as a ZIP64
     * archive has them (the end record itself plain here).
     */
    zip64?: boolean;
    /** Where the locator says the ZIP64 end record is, from where it is. */
    locatorPoints?: (record: number) => number;
    /** Bytes between the directory and the end record. */
    between?: Buffer;
    /** The end record's comment, written. */
    archiveComment?: Buffer;
  } = {},
): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = typeof e.name === "string" ? Buffer.from(e.name, "utf8") : e.name;
    const data = e.data ?? Buffer.alloc(0);
    const method = e.method ?? 8;
    const body = e.body ?? (method === 8 ? zlib.deflateRawSync(data) : data);
    const flags = (e.utf8 === false ? 0 : 0x800) | (e.flags ?? 0);
    const crc = (e.crc ?? zlib.crc32(data)) >>> 0;
    const csize = (e.csize ?? body.length) >>> 0;
    const usize = (e.usize ?? data.length) >>> 0;
    const extra = e.extra ?? Buffer.alloc(0);
    const localExtra = e.localExtra ?? Buffer.alloc(0);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE((e.localSizes ?? csize) >>> 0, 18);
    local.writeUInt32LE((e.localSizes ?? usize) >>> 0, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(localExtra.length, 28);
    parts.push(local, name, localExtra, body);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0);
    c.writeUInt16LE(20, 4);
    c.writeUInt16LE(20, 6);
    c.writeUInt16LE(flags, 8);
    c.writeUInt16LE(method, 10);
    c.writeUInt32LE(crc, 16);
    c.writeUInt32LE(csize, 20);
    c.writeUInt32LE(usize, 24);
    c.writeUInt16LE(name.length, 28);
    c.writeUInt16LE(extra.length, 30);
    c.writeUInt16LE(e.diskStart ?? 0, 34);
    c.writeUInt32LE(e.localAt ?? offset, 42);
    central.push(c, name, extra);
    offset += 30 + name.length + localExtra.length + body.length;
  }
  const cd = Buffer.concat(central);
  const records: Buffer[] = [];
  if (end.zip64) {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeBigUInt64LE(44n, 4);
    record.writeUInt16LE(45, 12);
    record.writeUInt16LE(45, 14);
    record.writeBigUInt64LE(BigInt(entries.length), 24);
    record.writeBigUInt64LE(BigInt(entries.length), 32);
    record.writeBigUInt64LE(BigInt(cd.length), 40);
    record.writeBigUInt64LE(BigInt(offset), 48);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    const at = offset + cd.length;
    locator.writeBigUInt64LE(BigInt(end.locatorPoints ? end.locatorPoints(at) : at), 8);
    locator.writeUInt32LE(1, 16);
    records.push(record, locator);
  }
  if (end.between) records.push(end.between);
  const comment = end.archiveComment ?? Buffer.alloc(0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(end.disk ?? 0, 4);
  eocd.writeUInt16LE(end.count ?? entries.length, 8);
  eocd.writeUInt16LE(end.count ?? entries.length, 10);
  eocd.writeUInt32LE(end.cdSize ? end.cdSize(cd.length) : cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(end.comment ?? comment.length, 20);
  return Buffer.concat([...parts, cd, ...records, eocd, comment]);
}

/** Names as Python's `cp949` codec writes them, and that codec's whole two-byte table (make-fixtures.py). */
const CP949 = JSON.parse(fixture("cp949.json").toString("utf8")) as {
  table: { pairs: number; sha256: string };
  names: Record<string, string>;
};
const cp949 = (name: string) => Buffer.from(CP949.names[name]!, "hex");
/** `n` × '가' then `.txt`, as CP949 bytes (no UTF-8 flag). */
const longCp949 = (n: number) =>
  Buffer.concat([...Array.from({ length: n }, () => cp949("가")), Buffer.from(".txt")]);

const OK_ENTRY: Entry = { name: "메모.txt", data: text("메모") };

describe("C7 — a zip's files become the conversation's files, in zip order", () => {
  it("a standard tool's zip: six files named and ordered as in the zip, bytes as the tool unpacks them, read like uploads", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const real = app.fileExtracts!.enqueue.bind(app.fileExtracts);
    const queued: { id: string; stored: number }[] = [];
    vi.spyOn(app.fileExtracts!, "enqueue").mockImplementation((id: string) => {
      queued.push({ id, stored: app.files!.list(conv.id).length });
      real(id);
    });
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"), { name: "자료 묶음.zip" });
    expect(r.statusCode).toBe(201);
    const got = r.json<ZipAnswer>();
    expect(got.files.map((x) => x.name)).toEqual([
      "보고서.pdf",
      "표.xlsx",
      "메모.txt",
      "사진.png",
      "같은이름.txt",
      "같은이름 (2).txt",
    ]);
    expect(got.skipped).toEqual([]);
    // The server's list: these six in the same order, and nothing else (the zip itself is no file).
    expect((await listed(app, f.cookies.owner, conv.id)).map((x) => x.id)).toEqual(
      got.files.map((x) => x.id),
    );
    // The bytes of each, as Python's zipfile unpacks the same zip (c7.sha256).
    const want = fixture("c7.sha256")
      .toString("utf8")
      .trim()
      .split("\n")
      .map((l) => l.split("  ")[0]);
    const bytes: Buffer[] = [];
    for (const x of got.files) {
      const c = await app.inject({
        method: "GET",
        url: `/api/files/${x.id}/content`,
        headers: { ...LOCAL, cookie: f.cookies.owner },
      });
      expect(c.statusCode).toBe(200);
      bytes.push(c.rawPayload);
    }
    expect(bytes.map(sha)).toEqual(want);
    // Queued for extraction once all six were stored, in zip order.
    expect(queued).toEqual(got.files.map((x) => ({ id: x.id, stored: 6 })));
    // Each one's extraction is what the same bytes uploaded on their own get.
    const other = app.conversations!.create(f.users.owner.id);
    const alone: string[] = [];
    for (const [i, x] of got.files.entries()) {
      const u = await upload(app, f.cookies.owner, other.id, x.name, bytes[i]!);
      expect(u.statusCode).toBe(201);
      alone.push(u.json<UploadedFile>().id);
    }
    await app.fileExtracts!.idle();
    const result = (id: string) => {
      const e = app.fileExtracts!.get(id);
      return (
        e && {
          status: e.status,
          code: e.code,
          ocr: e.ocr,
          units: e.units,
          segments: e.segments,
          characters: e.characters,
        }
      );
    };
    expect(got.files.map((x) => result(x.id))).toEqual(alone.map(result));
    // Really read: the report, the sheet and the notes have text.
    expect(
      got.files.slice(0, 3).map((x) => [result(x.id)?.status, (result(x.id)?.characters ?? 0) > 0]),
    ).toEqual([
      ["ok", true],
      ["ok", true],
      ["ok", true],
    ]);
    expect(got.files.every((x) => result(x.id)?.status !== "pending")).toBe(true);
    expect(workFolders(dataDir)).toEqual([]);
  }, 120_000);

  it("its entries' upload ids are the zip's, numbered — one upload, several files", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip"), { uploadId });
    expect(r.statusCode).toBe(201);
    expect(r.json<ZipAnswer>().files.map((x) => x.uploadId)).toEqual([`${uploadId}:0`, `${uploadId}:1`]);
    // The same upload id again: a client error, nothing more stored.
    const again = await postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip"), { uploadId });
    expect(again.statusCode).toBe(400);
    expect(app.files!.list(conv.id)).toHaveLength(2);
  });
});

describe("C8 — entries left out, each with its reason; the ones an OS adds without a word", () => {
  it("three taken, eight left out (the 50 MB one never inflated), five not mentioned", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const inflate = vi.spyOn(zlib, "inflateRawSync");
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c8-k.zip"));
    expect(r.statusCode).toBe(201);
    const got = r.json<ZipAnswer>();
    expect(got.files.map((x) => x.name)).toEqual(["a.pdf", "b.docx", "c.csv"]);
    expect(got.skipped).toEqual([
      { name: "d.exe", reason: "unsupported" },
      { name: "e.svg", reason: "unsupported" },
      { name: "f.gif", reason: "unsupported" },
      { name: "g.doc", reason: "unsupported" },
      { name: "h.txt", reason: "empty" },
      { name: "i.pdf", reason: "mismatch" },
      { name: "j.zip", reason: "nested" },
      { name: "k.txt", reason: "too_large" },
    ]);
    expect(app.files!.list(conv.id)).toHaveLength(3);
    // Inflated: the four entries it took to look at (i.pdf is a PNG: read, then left out) — never k.txt (supplement ①).
    const limits = inflate.mock.calls.map((c) => (c[1] as zlib.ZlibOptions | undefined)?.maxOutputLength);
    expect(limits).toHaveLength(4);
    expect(limits.every((n) => n !== undefined && n < FILE_LIMITS.bytes)).toBe(true);
  });

  it("#702 C1·C4 — an .aac in a zip is taken; one holding something else is left out alone", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const mp4 = Buffer.concat([Buffer.from("\0\0\0\x18ftypM4A ", "latin1"), Buffer.alloc(64)]);
    const sound = adts();
    const r = await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([
        { name: "녹음.aac", data: sound },
        { name: "가짜.aac", data: mp4 },
      ]),
    );
    expect(r.statusCode, r.body).toBe(201);
    const got = r.json<ZipAnswer>();
    expect(got.files).toMatchObject([{ name: "녹음.aac", kind: "aac", bytes: sound.length }]);
    expect(got.skipped).toEqual([{ name: "가짜.aac", reason: "mismatch" }]);
    const stored = app.files!.pathOf(app.files!.get(got.files[0]!.id)!);
    expect(fs.readFileSync(stored).equals(sound)).toBe(true);
  });

  it("the e2e's zip (no 50 MB entry): seven left out", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c8.zip"));
    expect(r.statusCode).toBe(201);
    expect(r.json<ZipAnswer>().skipped.map((s) => s.name)).toEqual([
      "d.exe",
      "e.svg",
      "f.gif",
      "g.doc",
      "h.txt",
      "i.pdf",
      "j.zip",
    ]);
  });

  it("the quiet ones: under __MACOSX/, ._*, .DS_Store, Thumbs.db (any case) and folder entries", () => {
    for (const p of [
      "__MACOSX/._a.pdf",
      "__MACOSX/x/y.pdf",
      "._b.docx",
      "a/._c.pdf",
      ".DS_Store",
      "x/.DS_Store",
      "Thumbs.db",
      "THUMBS.DB",
      "x/",
    ])
      expect(isQuietEntry(p), p).toBe(true);
    for (const p of ["a.pdf", "MACOSX/a.pdf", "x/__MACOSX/a.pdf", "a._b.pdf", "DS_Store", "thumbs.db.pdf"])
      expect(isQuietEntry(p), p).toBe(false);
  });
});

describe("C9 — a zip refused whole, with its reason", () => {
  it("a name out of the archive (checked on its bytes), or longer than 1,024 characters once read: zip_path", async () => {
    const bad = [
      "../x.txt",
      "/x.txt",
      "C:x.txt",
      "a\\b.txt",
      "a/./b.txt",
      "a\0b.txt",
      `${"가".repeat(1021)}.txt`,
    ];
    const cases: [string, Buffer][] = bad.map((name) => [
      JSON.stringify(name).slice(0, 24),
      makeZip([OK_ENTRY, { name, data: text("x") }]),
    ]);
    cases.push([
      "1,025 characters, CP949, no flag",
      makeZip([OK_ENTRY, { name: longCp949(1021), utf8: false, data: text("x") }]),
    ]);
    const out = await refusedAs(cases);
    expect(Object.values(out)).toEqual(cases.map(() => "422 zip_path"));
  });

  it("encrypted: its own reason; ZIP64, several disks, another method, the same name twice, a CRC that does not match, a broken directory: one reason, zip_unreadable (spec v3)", async () => {
    const good = makeZip([OK_ENTRY, { name: "b.txt", data: text("b") }]);
    const broken = Buffer.from(good);
    broken.writeUInt32LE(0x02014b51, broken.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])));
    const out = await refusedAs([
      ["encrypted", makeZip([OK_ENTRY, { name: "b.txt", data: text("b"), flags: 0x1 }])],
      ["zip64 end record", makeZip([OK_ENTRY], { count: 0xffff })],
      ["zip64 entry", makeZip([OK_ENTRY, { name: "b.txt", data: text("b"), csize: 0xffffffff }])],
      ["several disks", makeZip([OK_ENTRY], { disk: 1 })],
      ["bzip2", makeZip([OK_ENTRY, { name: "b.txt", data: text("b"), method: 12 }])],
      ["same name twice", makeZip([OK_ENTRY, { ...OK_ENTRY, data: text("둘") }])],
      ["crc", makeZip([OK_ENTRY, { name: "b.txt", data: text("b"), crc: 12345 }])],
      ["broken directory", broken],
    ]);
    const { encrypted, ...structure } = out;
    expect(encrypted).toBe("422 zip_encrypted");
    expect(Object.keys(structure)).toHaveLength(7);
    expect(Object.values(structure)).toEqual(Object.keys(structure).map(() => "422 zip_unreadable"));
  });

  it("the same path twice by its bytes, whatever the UTF-8 flag says (review 3): refused, nothing stored — the same name in two folders is still numbered", async () => {
    const out = await refusedAs([
      ["flag, then no flag", makeZip([OK_ENTRY, { ...OK_ENTRY, utf8: false, data: text("둘") }])],
      [
        "no flag, then flag",
        makeZip([
          { ...OK_ENTRY, utf8: false },
          { ...OK_ENTRY, data: text("둘") },
        ]),
      ],
      [
        "in a folder",
        makeZip([
          OK_ENTRY,
          { name: "가/메모.txt", data: text("하나") },
          { name: "가/메모.txt", utf8: false, data: text("둘") },
        ]),
      ],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "422 zip_unreadable"));
    // Two folders, one name — read with and without the flag: both taken, the second numbered.
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const r = await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([
        { name: "가/메모.txt", data: text("하나") },
        { name: "나/메모.txt", utf8: false, data: text("둘") },
      ]),
    );
    expect(r.statusCode).toBe(201);
    expect(r.json<ZipAnswer>().files.map((x) => x.name)).toEqual(["메모.txt", "메모 (2).txt"]);
  });

  it("a zip by its first bytes only (spec v3, review 3): a WAV or a PDF ending in an end record, text starting PK00 or with the split signature — 415, nothing stored", async () => {
    const emptyEnd = Buffer.concat([Buffer.from("PK\x05\x06", "latin1"), Buffer.alloc(18)]);
    const wav = Buffer.alloc(64);
    wav.write("RIFF", 0, "latin1");
    wav.writeUInt32LE(56 + emptyEnd.length, 4);
    wav.write("WAVEfmt ", 8, "latin1");
    const out = await refusedAs([
      ["wav ending in an end record", Buffer.concat([wav, emptyEnd])],
      ["pdf ending in an end record", Buffer.concat([PDF, emptyEnd])],
      ["text starting PK00", Buffer.from("PK00 is how this note starts\n")],
      ["text starting with the split signature", Buffer.from("PK\x07\x08 then words\n", "latin1")],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "415 file_type_mismatch"));
  });

  it("ZIP64 wherever it shows (review 1): the standard tool's, a central or local ZIP64 field, local sizes, the locator, an entry's disk", async () => {
    const plain = { name: "b.txt", data: text("b") };
    const out = await refusedAs([
      // Python's zipfile with force_zip64: its marks are in the local header only.
      ["standard tool", fixture("zip64.zip")],
      ["central field", makeZip([OK_ENTRY, { ...plain, extra: ZIP64_FIELD }])],
      ["local field", makeZip([OK_ENTRY, { ...plain, localExtra: ZIP64_FIELD }])],
      ["local sizes", makeZip([OK_ENTRY, { ...plain, localSizes: 0xffffffff }])],
      ["ZIP64 end record and locator", makeZip([OK_ENTRY, plain], { zip64: true })],
      ["entry disk 0xFFFF", makeZip([OK_ENTRY, { ...plain, diskStart: 0xffff }])],
      ["entry on disk 1", makeZip([OK_ENTRY, { ...plain, diskStart: 1 }])],
      // An entry left out (not a kind the app takes) is checked as much.
      [
        "left out, local field",
        makeZip([OK_ENTRY, { name: "d.exe", data: Buffer.from("MZ"), localExtra: ZIP64_FIELD }]),
      ],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "422 zip_unreadable"));
    // Any other extra field is fine.
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const timestamp = Buffer.from([0x55, 0x54, 0x05, 0x00, 0x01, 0, 0, 0, 0]);
    const ok = await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([{ ...plain, extra: timestamp, localExtra: timestamp }]),
    );
    expect(ok.statusCode).toBe(201);
  });

  it("the directory as declared (review 1): its length, the end record's comment, every entry's place — read or not — and no two entries sharing bytes", async () => {
    const two = [OK_ENTRY, { name: "b.txt", data: text("b") }];
    const out = await refusedAs([
      ["directory longer than read", makeZip(two, { cdSize: (n) => n + 4 })],
      ["directory shorter than read", makeZip(two, { cdSize: (n) => n - 1 })],
      ["comment past the end", makeZip(two, { comment: 10 })],
      // Entries left out (a kind the app does not take, or empty) are never inflated: their places are checked all the same.
      [
        "left out, data past its place",
        makeZip([OK_ENTRY, { name: "d.exe", data: Buffer.from("MZ"), csize: 4096 }]),
      ],
      ["left out, header out of the data", makeZip([OK_ENTRY, { name: "h.txt", localAt: 1 << 20 }])],
      [
        "left out, shares the first's bytes",
        makeZip([OK_ENTRY, { name: "d.exe", data: Buffer.from("MZ"), localAt: 0 }]),
      ],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "422 zip_unreadable"));
  });

  it("too large or too complex: 256 MiB declared in all, a ratio of 401 above 1 MiB, a header that lies, 5,001 entries", async () => {
    // Six honest entries of 45 MB that deflate about 230:1 (one deflated body, six times): 270 MB in all.
    let seed = 372;
    const letter = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return 97 + (seed % 26);
    };
    const block = () => {
      const b = Buffer.alloc(4096, 0x20);
      for (let j = 0; j < 16; j++) b[j] = letter();
      b[4095] = 0x0a;
      return b;
    };
    const plain = Buffer.concat(Array.from({ length: (45 * MB) / 4096 }, block));
    const body = zlib.deflateRawSync(plain);
    const crc = zlib.crc32(plain);
    const declared = Array.from({ length: 6 }, (_, i): Entry => ({
      name: `t${i}.txt`,
      body,
      usize: plain.length,
      crc,
    }));
    expect(plain.length / body.length).toBeLessThan(400);
    const out = await refusedAs([
      ["total", makeZip(declared)],
      ["ratio 401", makeZip([OK_ENTRY, { name: "big.txt", usize: 401 * 5000, csize: 5000 }])],
      [
        "lying header",
        makeZip([OK_ENTRY, { name: "bomb.txt", data: Buffer.alloc(10 * MB, 0x20), usize: 1024 }]),
      ],
      [
        "5,001 entries",
        makeZip(Array.from({ length: 5001 }, (_, i) => ({ name: `${i}.txt`, data: text(String(i)) }))),
      ],
    ]);
    expect(Object.values(out)).toEqual(Array(4).fill("422 zip_too_large"));
  });

  it("the lying header: the inflater gets the declared size + 1 as its limit, and the zip is refused (supplement ②)", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const inflate = vi.spyOn(zlib, "inflateRawSync");
    const r = await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([{ name: "bomb.txt", data: Buffer.alloc(10 * MB, 0x20), usize: 1024 }]),
    );
    expect(r.json()).toEqual({ error: "zip_too_large" });
    expect((inflate.mock.calls.at(-1)![1] as zlib.ZlibOptions).maxOutputLength).toBe(1025);
    // The worker's reason for it (its list inflates nothing; taking it does).
    await expect(unzip({ mode: "list" }, { buffer: fixture("bomb.zip") })).resolves.toMatchObject({
      ok: true,
    });
    await expect(
      unzip({ mode: "extract", out: tmp(), take: [0, 1] }, { buffer: fixture("bomb.zip") }),
    ).rejects.toMatchObject({
      code: "extract_too_large",
      reason: "bomb",
    });
  });

  it("nothing to take: zip_empty with each entry's reason — the quiet ones not among them", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const r = await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([
        { name: "d.exe", data: Buffer.from("MZ") },
        { name: "h.txt" },
        { name: ".DS_Store", data: Buffer.from("x") },
        { name: "x/" },
      ]),
    );
    expect(r.statusCode).toBe(422);
    expect(r.json()).toEqual({
      error: "zip_empty",
      skipped: [
        { name: "d.exe", reason: "unsupported" },
        { name: "h.txt", reason: "empty" },
      ],
    });
  });

  it("the zip file itself: not a zip, over 50 MB, empty, not named .zip; and a .zip upload is still not a file", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const code = async (r: Promise<{ statusCode: number; json: <T>() => T }>) => {
      const x = await r;
      return `${x.statusCode} ${x.json<{ error: string }>().error}`;
    };
    expect(await code(postZip(app, f.cookies.owner, conv.id, Buffer.from("not a zip at all")))).toBe(
      "415 file_type_mismatch",
    );
    expect(await code(postZip(app, f.cookies.owner, conv.id, Buffer.alloc(FILE_LIMITS.bytes + 1)))).toBe(
      "413 file_too_large",
    );
    expect(await code(postZip(app, f.cookies.owner, conv.id, Buffer.alloc(0)))).toBe("400 file_empty");
    expect(await code(postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"), { name: "묶음.txt" }))).toBe(
      "415 file_type_unsupported",
    );
    expect(await code(upload(app, f.cookies.owner, conv.id, "묶음.zip", fixture("c7.zip")))).toBe(
      "415 file_type_unsupported",
    );
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("each reader refusal maps to its reason — the structure's all to one (spec v3); a run that failed for nothing in the zip is zip_unavailable", () => {
    const table: [string, string | undefined, string][] = [
      ["extract_path_escape", "path", "zip_path"],
      ["extract_zip_invalid", "encrypted", "zip_encrypted"],
      ["extract_zip_invalid", "zip64", "zip_unreadable"],
      ["extract_zip_invalid", "split", "zip_unreadable"],
      ["extract_zip_invalid", "method", "zip_unreadable"],
      ["extract_zip_invalid", "duplicate", "zip_unreadable"],
      ["extract_zip_invalid", "crc", "zip_unreadable"],
      ["extract_zip_invalid", "damaged", "zip_unreadable"],
      ["extract_too_large", "total", "zip_too_large"],
      ["extract_too_large", "bomb", "zip_too_large"],
      ["limit", undefined, "zip_too_large"],
      ["timeout", undefined, "zip_timeout"],
      ["unavailable", undefined, "zip_unavailable"],
      ["unreadable", undefined, "zip_unavailable"],
      ["extract_failed", undefined, "zip_unavailable"],
      ["extract_changed", undefined, "zip_unavailable"],
    ];
    for (const [code, reason, want] of table)
      expect(zipErrorOf(code, reason), `${code}/${reason}`).toBe(want);
  });
});

describe("reviews 2–5: ZIP64 only where it is, one end record, split archives", () => {
  /** A locator's signature and 16 bytes: what a ZIP64 locator would be, as the last bytes of the directory. */
  const LOCATOR_BYTES = Buffer.concat([Buffer.from("PK\x06\x07", "latin1"), Buffer.alloc(16)]);
  const LOCATOR_NAME = Buffer.concat([Buffer.from("PK\x06\x07", "latin1"), Buffer.alloc(16, 0x78)]);
  /** Posts each zip to a fresh conversation: its answer and the names stored. */
  async function posted(cases: [string, Buffer][]) {
    const { app, f } = await newApp();
    const out: Record<string, string> = {};
    for (const [what, body] of cases) {
      const conv = app.conversations!.create(f.users.owner.id);
      const r = await postZip(app, f.cookies.owner, conv.id, body);
      out[what] =
        r.statusCode === 201
          ? `201 ${r
              .json<ZipAnswer>()
              .files.map((x) => x.name)
              .join(",")}`
          : `${r.statusCode} ${r.json<{ error: string }>().error}`;
    }
    return out;
  }

  it("a locator's signature in the directory's own bytes is no locator — the last entry's comment, extra field or name: taken", async () => {
    // A comment field as an extra field (id 0xCAFE) holding the bytes.
    const extra = Buffer.concat([Buffer.from([0xfe, 0xca, LOCATOR_BYTES.length, 0x00]), LOCATOR_BYTES]);
    const out = await posted([
      // The standard tool's C7 zip, its last entry's comment ending in those bytes (make-fixtures.py).
      ["c7, last comment", fixture("comment-locator.zip")],
      ["last extra field", makeZip([OK_ENTRY, { name: "b.txt", data: text("b"), extra }])],
      // A name ending in the bytes (no NUL in a name): an entry left out, the zip taken.
      [
        "last name",
        makeZip([
          OK_ENTRY,
          { name: Buffer.concat([Buffer.from("b"), LOCATOR_NAME]), utf8: false, data: text("b") },
        ]),
      ],
    ]);
    expect(out["c7, last comment"]).toBe(
      "201 보고서.pdf,표.xlsx,메모.txt,사진.png,같은이름.txt,같은이름 (2).txt",
    );
    expect(out["last extra field"]).toBe("201 메모.txt,b.txt");
    expect(out["last name"]).toBe("201 메모.txt");
  });

  it("nothing between the directory and its end record (review 3): ZIP64 records — the locator pointing at its record, elsewhere or nowhere —, a locator alone, other bytes: refused, nothing stored", async () => {
    const two = [OK_ENTRY, { name: "b.txt", data: text("b") }];
    const out = await refusedAs([
      // The standard tool's C7 zip with the records Python's zipfile writes for a ZIP64 archive (review 3's sample).
      ["c7, ZIP64 records", withZip64Records(fixture("c7.zip"))],
      [
        "c7, ZIP64 records, the locator pointing elsewhere",
        withZip64Records(fixture("c7.zip"), (at) => at - 8),
      ],
      ["ZIP64 records", makeZip(two, { zip64: true })],
      [
        "ZIP64 records, the locator pointing past the end",
        makeZip(two, { zip64: true, locatorPoints: () => 2 ** 40 }),
      ],
      [
        "ZIP64 records, the locator pointing at the directory",
        makeZip(two, { zip64: true, locatorPoints: () => 0 }),
      ],
      ["a locator alone", makeZip(two, { between: LOCATOR_BYTES })],
      ["other bytes", makeZip(two, { between: Buffer.from("between") })],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "422 zip_unreadable"));
  });

  it("the end record is the last signature (review 3, as Python's zipfile and JSZip read it): an archive comment holding one is refused, nothing stored; other comments are taken", async () => {
    const refused = await refusedAs([
      ["both end signatures", fixture("comment-signatures.zip")],
      [
        "an end-record signature",
        makeZip([OK_ENTRY], {
          archiveComment: Buffer.concat([Buffer.from("PK\x05\x06", "latin1"), Buffer.alloc(30, 0x41)]),
        }),
      ],
      [
        // One that would fit: an empty archive's record (its own comment 2 bytes) with more of the comment after it.
        "a whole end record",
        makeZip([OK_ENTRY], {
          archiveComment: Buffer.concat([
            Buffer.from("PK\x05\x06", "latin1"),
            Buffer.alloc(16),
            Buffer.from([2, 0]),
            Buffer.from("ok and more words after it"),
          ]),
        }),
      ],
    ]);
    expect(Object.values(refused)).toEqual(Object.keys(refused).map(() => "422 zip_unreadable"));
    expect(
      await posted([
        ["a locator's signature", makeZip([OK_ENTRY], { archiveComment: LOCATOR_BYTES })],
        ["the longest comment", makeZip([OK_ENTRY], { archiveComment: Buffer.alloc(0xffff, 0x41) })],
      ]),
    ).toEqual({ "a locator's signature": "201 메모.txt", "the longest comment": "201 메모.txt" });
  });

  it("the true last signature, however few bytes follow it (review 4): in a comment of 4, 21, 22, 23 bytes or the longest, at its start, middle or end — refused, nothing stored; comments of 0, 1, 4, 21, 22, 23 bytes and the longest without one are taken", async () => {
    const c7 = fixture("c7.zip");
    const SIGNATURE = Buffer.from("PK\x05\x06", "latin1");
    /** A comment of `length` bytes of 'x', the end-record signature at `at` when given. */
    const comment = (length: number, at?: number) => {
      const b = Buffer.alloc(length, 0x78);
      if (at !== undefined) SIGNATURE.copy(b, at);
      return b;
    };
    const refused = await refusedAs([
      ["4 bytes: the signature", withArchiveComment(c7, comment(4, 0))],
      ["21 bytes, the signature first", withArchiveComment(c7, comment(21, 0))],
      ["22 bytes, the signature first", withArchiveComment(c7, comment(22, 0))],
      ["23 bytes, the signature first", withArchiveComment(c7, comment(23, 0))],
      ["64 bytes, the signature at 20", withArchiveComment(c7, comment(64, 20))],
      ["64 bytes, 22 bytes from the end", withArchiveComment(c7, comment(64, 42))],
      ["64 bytes, 21 bytes from the end", withArchiveComment(c7, comment(64, 43))],
      ["64 bytes, the last 4", withArchiveComment(c7, comment(64, 60))],
      ["the longest, the signature first", withArchiveComment(c7, comment(0xffff, 0))],
      ["the longest, in the middle", withArchiveComment(c7, comment(0xffff, 0x8000))],
      ["the longest, 21 bytes from the end", withArchiveComment(c7, comment(0xffff, 0xffff - 21))],
      ["the longest, the last 4", withArchiveComment(c7, comment(0xffff, 0xffff - 4))],
    ]);
    expect(Object.keys(refused)).toHaveLength(12);
    expect(Object.values(refused)).toEqual(Object.keys(refused).map(() => "422 zip_unreadable"));
    const taken = await posted([
      ["no comment", c7],
      ["1 byte", withArchiveComment(c7, comment(1))],
      ["4 bytes", withArchiveComment(c7, comment(4))],
      ["21 bytes", withArchiveComment(c7, comment(21))],
      ["22 bytes", withArchiveComment(c7, comment(22))],
      ["23 bytes", withArchiveComment(c7, comment(23))],
      ["the longest", withArchiveComment(c7, comment(0xffff))],
      ["three of the signature's bytes last", withArchiveComment(c7, Buffer.from("xxPK\x05", "latin1"))],
    ]);
    expect(Object.keys(taken)).toHaveLength(8);
    expect(Object.values(taken)).toEqual(
      Object.keys(taken).map(() => "201 보고서.pdf,표.xlsx,메모.txt,사진.png,같은이름.txt,같은이름 (2).txt"),
    );
  });

  it("a record read from a comment's bytes is not believed for its count (review 4): zip_unreadable, never zip_too_large — nor a directory too short for the entries it counts; a real 5,001 is still zip_too_large (C9)", async () => {
    const one = makeZip([OK_ENTRY]);
    const out = await refusedAs([
      [
        "four zero bytes and twenty spaces after the signature",
        withArchiveComment(
          one,
          Buffer.concat([Buffer.from("PK\x05\x06", "latin1"), Buffer.alloc(4), Buffer.alloc(20, 0x20)]),
        ),
      ],
      [
        "a count of 0x7FFF and nothing else",
        withArchiveComment(
          one,
          Buffer.concat([
            Buffer.from("PK\x05\x06", "latin1"),
            Buffer.alloc(4),
            Buffer.from([0xff, 0x7f, 0xff, 0x7f]),
            Buffer.alloc(10),
          ]),
        ),
      ],
      ["a count of 5,001 for one entry", makeZip([OK_ENTRY], { count: 5001 })],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "422 zip_unreadable"));
  });

  it("a count the directory does not hold is damage, not too many entries (review 5): 5,000 entries declared as 5,001 or 4,999 — zip_unreadable, nothing stored; 5,000 as 5,000 is taken (the limit) and 5,001 as 5,001 is zip_too_large", async () => {
    // One note and folder entries (left out without a word): a directory of 5,000 or 5,001 real entries.
    const entries = (n: number): Entry[] => [
      OK_ENTRY,
      ...Array.from({ length: n - 1 }, (_, i): Entry => ({ name: `d${i}/`, method: 0 })),
    ];
    const out = await refusedAs([
      ["5,000 declared as 5,001", makeZip(entries(5000), { count: 5001 })],
      ["5,000 declared as 4,999", makeZip(entries(5000), { count: 4999 })],
      ["5,001 declared as 5,001", makeZip(entries(5001))],
    ]);
    expect(out).toEqual({
      "5,000 declared as 5,001": "422 zip_unreadable",
      "5,000 declared as 4,999": "422 zip_unreadable",
      "5,001 declared as 5,001": "422 zip_too_large",
    });
    expect(await posted([["5,000 declared as 5,000", makeZip(entries(5000))]])).toEqual({
      "5,000 declared as 5,000": "201 메모.txt",
    });
    // The extractor and xlsx_fill read through the same reader: damaged (doc_file_invalid), not too large.
    expect(() => openZip(makeZip(entries(5000), { count: 5001 }))).toThrow(
      expect.objectContaining({ code: "extract_zip_invalid", reason: "damaged" }),
    );
    expect(() => openZip(makeZip(entries(5001)))).toThrow(
      expect.objectContaining({ code: "extract_too_large", reason: "entries" }),
    );
  });

  it("a digital signature record closing the directory: taken (its length counted)", async () => {
    const one = makeZip([OK_ENTRY]);
    // The directory ends 22 bytes before the end; put the record there and count it in the directory's size.
    const eocdAt = one.length - 22;
    const signature = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x05, 0x04, 0x00]), Buffer.from("sign")]);
    const signed = Buffer.concat([one.subarray(0, eocdAt), signature, one.subarray(eocdAt)]);
    signed.writeUInt32LE(
      signed.readUInt32LE(signed.length - 22 + 12) + signature.length,
      signed.length - 22 + 12,
    );
    expect(await posted([["signed", signed]])).toEqual({ signed: "201 메모.txt" });
  });

  it("the extractor and xlsx_fill read a document and a workbook whose last comment holds the bytes as they read the originals", async () => {
    const original = (await extractRun({ path: path.join(EXTRACT_FIX, "sample.docx"), kind: "docx" })) as {
      segments: unknown;
    };
    const commented = (await extractRun({ path: path.join(FIX, "comment-locator.docx"), kind: "docx" })) as {
      segments: unknown;
    };
    expect(commented.segments).toEqual(original.segments);
    // The workbook is xlsx_fill's own form (fixtures/xlsx/fill-form.xlsx).
    const book = (await extractRun({ path: path.join(XLSX_FIX, "fill-form.xlsx"), kind: "xlsx" })) as {
      segments: unknown;
    };
    const commentedBook = (await extractRun({
      path: path.join(FIX, "comment-locator.xlsx"),
      kind: "xlsx",
    })) as {
      segments: unknown;
    };
    expect(commentedBook.segments).toEqual(book.segments);
    const fill = (file: Buffer) =>
      inProcessDocRunner()({
        kind: "xlsx_fill",
        fill: {
          file: file.toString("base64"),
          overwrite: false,
          sheets: [{ sheet: 1, cells: [{ i: 0, ...parseCellRef("AB2")!, value: "채움" }] }],
        },
      } as unknown as Parameters<ReturnType<typeof inProcessDocRunner>>[0]);
    const filled = await fill(fixture("comment-locator.xlsx"));
    const filledOriginal = await fill(fs.readFileSync(path.join(XLSX_FIX, "fill-form.xlsx")));
    // The same cell written, the same report and checks (the copy's bytes keep its own comment).
    if (!filled.ok || !filledOriginal.ok) throw new Error("fill refused");
    expect({ report: filled.report, checks: filled.checks }).toEqual({
      report: filledOriginal.report,
      checks: filledOriginal.checks,
    });
    expect(filled.report?.written).toHaveLength(1);
  });

  it("documents and workbooks whose archive comment holds end-record signatures — the measured examples of the decision record (reviews 3–6): what the upload stores, and what the upload, the extractor and xlsx_fill answer", async () => {
    const SIGNATURE = Buffer.from("PK\x05\x06", "latin1");
    /** The document's own 22-byte end record, copied as its comment (review 6). */
    const ownRecord = (buf: Buffer) => Buffer.from(buf.subarray(endRecordOf(buf), endRecordOf(buf) + 22));
    const rows: [string, Buffer | ((buf: Buffer) => Buffer)][] = [
      ["4 bytes: the signature", SIGNATURE],
      ["21 bytes: the signature and 17 x", Buffer.concat([SIGNATURE, Buffer.alloc(17, 0x78)])],
      // The upload's detector reads the copy, which points to the real directory: stored, as before #372.
      ["22 bytes: a copy of the document's own end record", ownRecord],
      ["22 bytes: the signature and 18 x", Buffer.concat([SIGNATURE, Buffer.alloc(18, 0x78)])],
      [
        "28 bytes: words around both end signatures",
        Buffer.from("see PK\x05\x06 and PK\x06\x07 in the comment", "latin1"),
      ],
      // Before #372 the extractor read this record's count (0x2020): too large there, damaged here.
      [
        "28 bytes: the signature, 4 zero bytes and 20 spaces",
        Buffer.concat([SIGNATURE, Buffer.alloc(4), Buffer.alloc(20, 0x20)]),
      ],
      // The upload's detector takes the first (34 bytes to the end); the extractor the last (4 bytes to the end).
      [
        "two signatures, the last 4 bytes from the end",
        Buffer.concat([SIGNATURE, Buffer.alloc(26, 0x78), SIGNATURE]),
      ],
    ];
    const { app, f } = await newApp();
    const dir = tmp();
    const out: Record<string, string> = {};
    for (const [what, comment] of rows) {
      const commented = (file: string) => {
        const plain = fs.readFileSync(file);
        return withArchiveComment(plain, typeof comment === "function" ? comment(plain) : comment);
      };
      const docx = commented(path.join(EXTRACT_FIX, "sample.docx"));
      const xlsx = commented(path.join(XLSX_FIX, "fill-form.xlsx"));
      const conv = app.conversations!.create(f.users.owner.id);
      // The upload — and when it stores the file, what reading it as an upload gives.
      const uploads: string[] = [];
      for (const [name, body] of [
        ["문서.docx", docx],
        ["표.xlsx", xlsx],
      ] as const) {
        const r = await upload(app, f.cookies.owner, conv.id, name, body);
        if (r.statusCode !== 201) {
          uploads.push(`${r.statusCode} ${r.json<{ error: string }>().error}`);
          continue;
        }
        await app.fileExtracts!.idle();
        const e = app.fileExtracts!.get(r.json<UploadedFile>().id);
        uploads.push(`201 ${e?.status} ${e?.code}`);
      }
      // What the conversation holds: nothing after a refusal, both after two stores (review 6).
      uploads.push(`files ${app.files!.list(conv.id).length}`);
      const extracted: string[] = [];
      for (const [file, body, kind] of [
        ["c.docx", docx, "docx"],
        ["c.xlsx", xlsx, "xlsx"],
      ] as const) {
        fs.writeFileSync(path.join(dir, file), body);
        extracted.push(
          await extractRun({ path: path.join(dir, file), kind }).then(
            () => "read",
            (e: { code?: string }) => String(e.code),
          ),
        );
      }
      const filled = await inProcessDocRunner()({
        kind: "xlsx_fill",
        fill: {
          file: xlsx.toString("base64"),
          overwrite: false,
          sheets: [{ sheet: 1, cells: [{ i: 0, ...parseCellRef("AB2")!, value: "채움" }] }],
        },
      } as unknown as Parameters<ReturnType<typeof inProcessDocRunner>>[0]);
      out[what] = `upload ${uploads.join(", ")} | extractor ${extracted.join(", ")} | xlsx_fill ${
        filled.ok ? "ok" : filled.code
      }`;
    }
    const stored = "upload 201 failed extract_zip_invalid, 201 failed extract_zip_invalid, files 2";
    const refused = "upload 415 file_type_mismatch, 415 file_type_mismatch, files 0";
    const read = "extractor extract_zip_invalid, extract_zip_invalid | xlsx_fill doc_file_invalid";
    expect(out).toEqual({
      "4 bytes: the signature": `${stored} | ${read}`,
      "21 bytes: the signature and 17 x": `${stored} | ${read}`,
      "22 bytes: a copy of the document's own end record": `${stored} | ${read}`,
      "22 bytes: the signature and 18 x": `${refused} | ${read}`,
      "28 bytes: words around both end signatures": `${refused} | ${read}`,
      "28 bytes: the signature, 4 zero bytes and 20 spaces": `${refused} | ${read}`,
      "two signatures, the last 4 bytes from the end": `${refused} | ${read}`,
    });
  });

  it("documents with ZIP64 marks in their local headers only (as force_zip64 writes them) are refused by the extractor and xlsx_fill too — the change the decision record states", async () => {
    // Rewritten here from the originals' entries with each local header in ZIP64 form (as make-fixtures.py's zip64.zip).
    const zip64Copy = (file: string) => {
      const plain = fs.readFileSync(path.join(EXTRACT_FIX, file));
      const entries = openZipForTest(plain);
      return makeZip(
        entries.map((e) => ({ name: e.name, data: e.data, localSizes: 0xffffffff, localExtra: ZIP64_FIELD })),
      );
    };
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "z.docx"), zip64Copy("sample.docx"));
    await expect(extractRun({ path: path.join(dir, "z.docx"), kind: "docx" })).rejects.toMatchObject({
      code: "extract_zip_invalid",
      reason: "zip64",
    });
    const r = await inProcessDocRunner()({
      kind: "xlsx_fill",
      fill: {
        file: zip64Copy("../xlsx/fill-form.xlsx").toString("base64"),
        overwrite: false,
        sheets: [{ sheet: 1, cells: [{ i: 0, ...parseCellRef("AB2")!, value: "채움" }] }],
      },
    } as unknown as Parameters<ReturnType<typeof inProcessDocRunner>>[0]);
    expect(r).toEqual({ ok: false, code: "doc_file_invalid" });
    // Review 3: the ZIP64 records between the directory and its end record — whatever the locator says — as well.
    for (const pointsAt of [undefined, (at: number) => at - 8]) {
      fs.writeFileSync(
        path.join(dir, "r.docx"),
        withZip64Records(fs.readFileSync(path.join(EXTRACT_FIX, "sample.docx")), pointsAt),
      );
      await expect(extractRun({ path: path.join(dir, "r.docx"), kind: "docx" })).rejects.toMatchObject({
        code: "extract_zip_invalid",
      });
      const filled = await inProcessDocRunner()({
        kind: "xlsx_fill",
        fill: {
          file: withZip64Records(fs.readFileSync(path.join(XLSX_FIX, "fill-form.xlsx")), pointsAt).toString(
            "base64",
          ),
          overwrite: false,
          sheets: [{ sheet: 1, cells: [{ i: 0, ...parseCellRef("AB2")!, value: "채움" }] }],
        },
      } as unknown as Parameters<ReturnType<typeof inProcessDocRunner>>[0]);
      expect(filled).toEqual({ ok: false, code: "doc_file_invalid" });
    }
  });

  it("Info-ZIP's split archive (spec v3): its last volume (.zip), its first (renamed .zip), one made in split mode that fits one volume and a middle part start with no ZIP's first bytes — 415, nothing stored", async () => {
    // Spec v3: a volume gets what the first bytes say (not a zip, or the one reason); either way nothing is stored.
    const out = await refusedAs([
      ["last volume", fixture("split.zip")],
      ["first volume", fixture("split.z01")],
      ["one volume", fixture("split-one.zip")],
      ["data only", fixture("split.z01").subarray(4 * 1024, 20 * 1024)],
    ]);
    expect(Object.values(out)).toEqual(Object.keys(out).map(() => "415 file_type_mismatch"));
  });
});

describe("C10 — names", () => {
  /** The stored names of a zip's files, each zip in a conversation of its own. */
  async function namer() {
    const { app, f } = await newApp();
    return async (entries: Entry[]) => {
      const conv = app.conversations!.create(f.users.owner.id);
      const r = await postZip(app, f.cookies.owner, conv.id, makeZip(entries));
      expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
      return r.json<ZipAnswer>().files.map((x) => x.name);
    };
  }

  it("UTF-8 with or without the flag, CP949 with its extension area, and neither: '항목 N'", async () => {
    const nameOf = await namer();
    expect(await nameOf([{ name: "폴더/보고서.pdf", data: PDF }])).toEqual(["보고서.pdf"]);
    expect(await nameOf([{ name: "보고서.pdf", utf8: false, data: PDF }])).toEqual(["보고서.pdf"]);
    expect(await nameOf([{ name: cp949("보고서.pdf"), utf8: false, data: PDF }])).toEqual(["보고서.pdf"]);
    expect(await nameOf([{ name: cp949("똠얌꿍.txt"), utf8: false, data: text("똠얌꿍") }])).toEqual([
      "똠얌꿍.txt",
    ]);
    expect(
      await nameOf([
        { name: "a.txt", data: text("a") },
        { name: "b.txt", data: text("b") },
        {
          name: Buffer.concat([Buffer.from([0x80, 0xff, 0x80]), Buffer.from(".pdf")]),
          utf8: false,
          data: PDF,
        },
      ]),
    ).toEqual(["a.txt", "b.txt", "항목 3.pdf"]);
  });

  it("one file name in two folders whose names are in different encodings (review 4): both taken and numbered, in either order, each with its own bytes — entries are told apart by place, a duplicate only by its bytes", async () => {
    const { app, f } = await newApp();
    // CP949 '가' is B0 A1 — read one byte to a character, the same as UTF-8 '°¡'.
    const cp949Ga = (rest: string): Entry["name"] => Buffer.concat([cp949("가"), Buffer.from(rest)]);
    const cases: [string, Entry[]][] = [
      [
        "CP949 가/ then UTF-8 °¡/",
        [
          { name: cp949Ga("/a.txt"), utf8: false, data: text("하나") },
          { name: "°¡/a.txt", data: text("둘") },
        ],
      ],
      [
        "UTF-8 °¡/ then CP949 가/",
        [
          { name: "°¡/a.txt", data: text("하나") },
          { name: cp949Ga("/a.txt"), utf8: false, data: text("둘") },
        ],
      ],
      [
        "both UTF-8",
        [
          { name: "가/a.txt", data: text("하나") },
          { name: "°¡/a.txt", data: text("둘") },
        ],
      ],
      [
        "one folder, two names in two encodings",
        [
          { name: cp949Ga("/a.txt"), utf8: false, data: text("하나") },
          { name: "가/b.txt", data: text("둘") },
        ],
      ],
      [
        // Two paths that read alike but are not the same bytes: two entries (the rule is the bytes, spec v3 C9).
        "one folder, one name in two encodings",
        [
          { name: cp949Ga("/a.txt"), utf8: false, data: text("하나") },
          { name: "가/a.txt", data: text("둘") },
        ],
      ],
    ];
    const out: Record<string, string[]> = {};
    for (const [what, entries] of cases) {
      const conv = app.conversations!.create(f.users.owner.id);
      const r = await postZip(app, f.cookies.owner, conv.id, makeZip(entries));
      expect(r.statusCode, `${what}: ${r.body}`).toBe(201);
      out[what] = [];
      for (const x of r.json<ZipAnswer>().files) {
        const c = await app.inject({
          method: "GET",
          url: `/api/files/${x.id}/content`,
          headers: { ...LOCAL, cookie: f.cookies.owner },
        });
        out[what]!.push(`${x.name} ${c.rawPayload.toString("utf8").trim()}`);
      }
    }
    expect(out).toEqual({
      "CP949 가/ then UTF-8 °¡/": ["a.txt 하나", "a (2).txt 둘"],
      "UTF-8 °¡/ then CP949 가/": ["a.txt 하나", "a (2).txt 둘"],
      "both UTF-8": ["a.txt 하나", "a (2).txt 둘"],
      "one folder, two names in two encodings": ["a.txt 하나", "b.txt 둘"],
      "one folder, one name in two encodings": ["a.txt 하나", "a (2).txt 둘"],
    });
    // The extractor and xlsx_fill still look entries up by their read name: there the two read alike, one name twice.
    expect(() =>
      openZip(
        makeZip([
          { name: cp949Ga("/a.txt"), utf8: false, data: text("하나") },
          { name: "°¡/a.txt", data: text("둘") },
        ]),
      ),
    ).toThrow(expect.objectContaining({ code: "extract_zip_invalid", reason: "duplicate" }));
  });

  it("cut to 200 characters keeping the extension; control and bidi characters dropped; the length limit counts characters", async () => {
    const nameOf = await namer();
    const [long] = await nameOf([{ name: `${"가".repeat(246)}.txt`, data: text("x") }]);
    expect(long).toBe(`${"가".repeat(196)}.txt`);
    expect(await nameOf([{ name: "보고‮서\u0007.txt", data: text("x") }])).toEqual(["보고서.txt"]);
    // No UTF-8 flag, CP949: 600 characters (1,200 bytes) and 1,024 are taken — and cut to 200.
    expect(await nameOf([{ name: longCp949(596), utf8: false, data: text("x") }])).toEqual([
      `${"가".repeat(196)}.txt`,
    ]);
    expect(await nameOf([{ name: longCp949(1020), utf8: false, data: text("x") }])).toEqual([
      `${"가".repeat(196)}.txt`,
    ]);
  });

  it("a known secret in a name is masked — stored, listed, left out, logged: never the value; numbered names masked whole, within 200", async () => {
    const { app, f, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const secret = `sk-ant-ZIPNAMESECRET${"q".repeat(24)}`;
    // A value that only the number makes: '<name> (2)'.
    const suffixed = "ZIPSUFFIXSECRET (2)";
    for (const s of [secret, suffixed]) {
      knownSecrets.add(s);
      closers.push(() => knownSecrets.remove(s));
    }
    // Long: masked before it is cut, and numbered within 200.
    const long = `${"나".repeat(190)}-${secret}.txt`;
    const r = await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([
        { name: `a/키-${secret}.txt`, data: text("1") },
        { name: `b/키-${secret}.txt`, data: text("2") },
        { name: "a/ZIPSUFFIXSECRET.txt", data: text("3") },
        { name: "b/ZIPSUFFIXSECRET.txt", data: text("4") },
        { name: `a/${long}`, data: text("5") },
        { name: `b/${long}`, data: text("6") },
        { name: `${secret}.exe`, data: Buffer.from("MZ") },
      ]),
    );
    expect(r.statusCode).toBe(201);
    const got = r.json<ZipAnswer>();
    const names = got.files.map((x) => x.name);
    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    for (const n of names) expect(chars(n), n).toBeLessThanOrEqual(FILE_LIMITS.nameChars);
    expect(names[1]).toMatch(/ \(2\)\.txt$/);
    expect(names[3]).not.toContain(suffixed);
    expect(got.skipped).toHaveLength(1);
    const everywhere = JSON.stringify([
      got,
      app.files!.list(conv.id),
      await listed(app, f.cookies.owner, conv.id),
      log,
    ]);
    expect(everywhere).not.toContain(secret);
    expect(everywhere).not.toContain("ZIPNAMESECRET");
    expect(everywhere).not.toContain(suffixed);
  });

  it("numbered names: ' (n)' before the extension, the stem cut so the whole stays within 200", () => {
    expect(zipFileNames(["a/같은이름.txt", "b/같은이름.txt", "c/같은이름.txt"])).toEqual([
      "같은이름.txt",
      "같은이름 (2).txt",
      "같은이름 (3).txt",
    ]);
    const [, second] = zipFileNames([`${"가".repeat(250)}.txt`, `x/${"가".repeat(250)}.txt`]);
    expect(second).toBe(`${"가".repeat(192)} (2).txt`);
    expect(chars(second!)).toBe(FILE_LIMITS.nameChars);
    expect(zipFileNames(["", "/"])).toEqual(["file", "file (2)"]);
  });

  it("CP949: the decoder reads every two-byte sequence as Python's cp949 codec does (digest of the whole table)", () => {
    let lines = "";
    let pairs = 0;
    const hex = (v: number, w: number) => v.toString(16).toUpperCase().padStart(w, "0");
    for (let lead = 0x81; lead <= 0xfe; lead++)
      for (let trail = 0x41; trail <= 0xfe; trail++) {
        const s = decodeCp949(Uint8Array.of(lead, trail));
        if (s === undefined || chars(s) !== 1) continue;
        lines += `${hex(lead, 2)}${hex(trail, 2)}=${hex(s.codePointAt(0)!, 4)}\n`;
        pairs++;
      }
    expect({ pairs, sha256: crypto.createHash("sha256").update(lines).digest("hex") }).toEqual(CP949.table);
    // Bytes that are neither: a lone lead byte, 0x80, a user-defined row.
    for (const b of [[0xb0], [0x80, 0x41], [0xc9, 0xa1], [0xfe, 0xa1]])
      expect(decodeCp949(Uint8Array.from(b)), String(b)).toBeUndefined();
    // With the UTF-8 flag, bytes that are not UTF-8 are not read as CP949.
    expect(entryName(cp949("보고서.pdf"), true, 4)).toBe("항목 5.pdf");
  });
});

describe("C11 — places: all of a zip or none", () => {
  /** A conversation holding `n` files already. */
  async function holding(app: App, cookie: string, ownerId: string, n: number) {
    const conv = app.conversations!.create(ownerId);
    for (let i = 0; i < n; i++)
      expect((await upload(app, cookie, conv.id, `있던-${i + 1}.txt`, text(String(i)))).statusCode).toBe(201);
    return conv;
  }

  it("(a) three places left, four files in the zip: refused with both numbers, nothing stored", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = await holding(app, f.cookies.owner, f.users.owner.id, 17);
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c11-four.zip"));
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "zip_no_room", remaining: 3, entries: 4 });
    expect(app.files!.list(conv.id)).toHaveLength(17);
    expect(storedFiles(app, f.users.owner.id, conv.id)).toHaveLength(17);
    expect(workFolders(dataDir)).toEqual([]);
    // No place left at all: refused before it is read, as an upload is.
    const full = await holding(app, f.cookies.owner, f.users.owner.id, 20);
    const r2 = await postZip(app, f.cookies.owner, full.id, fixture("c11-two.zip"));
    expect(`${r2.statusCode} ${r2.json<{ error: string }>().error}`).toBe("409 too_many_files");
  });

  for (const what of ["(b) two tabs drop a zip at the same moment", "(c) one tab drops two zips at once"])
    it(`${what}, ten times: 19 files — one zip whole, the other none and why`, async () => {
      const { app, f } = await newApp();
      for (let round = 0; round < 10; round++) {
        const conv = await holding(app, f.cookies.owner, f.users.owner.id, 17);
        const both = await Promise.all([
          postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip")),
          postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip")),
        ]);
        const answers = both
          .map(
            (r) =>
              `${r.statusCode} ${r.statusCode === 201 ? r.json<ZipAnswer>().files.length : r.json<{ error: string }>().error}`,
          )
          .sort();
        expect(answers, `round ${round + 1}`).toEqual(["201 2", "409 zip_no_room"]);
        expect(both.find((r) => r.statusCode === 409)!.json()).toMatchObject({ remaining: 1, entries: 2 });
        expect(app.files!.list(conv.id), `round ${round + 1}`).toHaveLength(19);
        expect(storedFiles(app, f.users.owner.id, conv.id)).toHaveLength(19);
      }
    }, 60_000);
});

describe("C12 — taken back by its upload id: before, while and after it is unpacked", () => {
  it("cancelled before it came: refused when it comes, the record resolved", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"), { uploadId });
    expect(r.json()).toEqual({ error: "upload_cancelled" });
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
  });

  it("cancelled while it is unpacked: the run stops, nothing is stored, the record and the work folder go", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const stopped: AbortSignal[] = [];
    const runner: UnzipRunner = (_job, o) => {
      started();
      return new Promise<UnzipResult>((resolve) => {
        stopped.push(o.signal);
        o.signal.addEventListener("abort", () => resolve({ ok: false, code: "aborted" }), { once: true });
      });
    };
    const { app, f, dataDir } = await newApp({ zips: { runner } });
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const answer = postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"), { uploadId });
    await running;
    expect(workFolders(dataDir)).toHaveLength(1);
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    const r = await answer;
    expect(r.statusCode).toBe(409);
    expect(r.json()).toEqual({ error: "upload_cancelled" });
    expect(stopped[0]!.aborted).toBe(true);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
    expect(workFolders(dataDir)).toEqual([]);
  });

  it("cancelled once stored: every file of the zip goes; one file taken out alone leaves the others", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"), { uploadId });
    const got = r.json<ZipAnswer>();
    // One file of it, by its file id: only that one.
    const one = await app.inject({
      method: "DELETE",
      url: `/api/files/${got.files[2]!.id}`,
      headers: { ...WRITE, cookie: f.cookies.owner },
    });
    expect(one.statusCode).toBeLessThan(300);
    expect((await listed(app, f.cookies.owner, conv.id)).map((x) => x.id)).toEqual(
      got.files.filter((_, i) => i !== 2).map((x) => x.id),
    );
    // The zip by its upload id: all the rest.
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(storedFiles(app, f.users.owner.id, conv.id)).toEqual([]);
    expect(app.files!.isCancelled(f.users.owner.id, uploadId)).toBe(false);
  });

  it("one of its files already sent: the zip's cancel changes nothing", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const got = (
      await postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip"), { uploadId })
    ).json<ZipAnswer>();
    const sent = app.conversations!.append(conv.id, {
      role: "user",
      parts: [{ type: "text", text: "보냄" }],
    });
    app.files!.attach(conv.id, sent.id, [got.files[0]!.id]);
    expect((await cancel(app, f.cookies.owner, uploadId)).json()).toEqual({ error: "file_attached" });
    expect(app.files!.list(conv.id)).toHaveLength(2);
  });
});

describe("one upload id, one upload — a file's or a zip's (review 1)", () => {
  /** Files in each of the user's conversations, by conversation. */
  const counts = (app: App, ...ids: string[]) => ids.map((id) => app.files!.list(id).length);

  it("a file's upload id is refused for a zip, in any conversation; the cancel takes the file only", async () => {
    const { app, f } = await newApp();
    const a = app.conversations!.create(f.users.owner.id);
    const b = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    const file = await app.inject({
      method: "POST",
      url: `/api/conversations/${a.id}/files`,
      headers: {
        ...WRITE,
        cookie: f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": "메모.txt",
        "x-upload-id": uploadId,
      },
      payload: text("메모"),
    });
    expect(file.statusCode).toBe(201);
    const zip = await postZip(app, f.cookies.owner, b.id, fixture("c11-two.zip"), { uploadId });
    expect(`${zip.statusCode} ${zip.json<{ error: string }>().error}`).toBe("400 invalid_request");
    expect(counts(app, a.id, b.id)).toEqual([1, 0]);
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect(counts(app, a.id, b.id)).toEqual([0, 0]);
  });

  it("a zip's upload id is refused for a file, in any conversation; the cancel takes the zip's files only", async () => {
    const { app, f } = await newApp();
    const a = app.conversations!.create(f.users.owner.id);
    const b = app.conversations!.create(f.users.owner.id);
    const other = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    expect((await postZip(app, f.cookies.owner, b.id, fixture("c11-two.zip"), { uploadId })).statusCode).toBe(
      201,
    );
    const file = await app.inject({
      method: "POST",
      url: `/api/conversations/${a.id}/files`,
      headers: {
        ...WRITE,
        cookie: f.cookies.owner,
        "content-type": "application/octet-stream",
        "x-file-name": "메모.txt",
        "x-upload-id": uploadId,
      },
      payload: text("메모"),
    });
    expect(`${file.statusCode} ${file.json<{ error: string }>().error}`).toBe("400 invalid_request");
    // Someone else's upload in a third conversation is not touched by this cancel.
    expect((await upload(app, f.cookies.owner, other.id, "다른.txt", text("다른"))).statusCode).toBe(201);
    expect(counts(app, a.id, b.id, other.id)).toEqual([0, 2, 1]);
    expect((await cancel(app, f.cookies.owner, uploadId)).statusCode).toBe(200);
    expect(counts(app, a.id, b.id, other.id)).toEqual([0, 0, 1]);
  });

  it("the store refuses it too, whichever comes first", async () => {
    const { app, f } = await newApp();
    expect(app.files!.uploadTaken(f.users.owner.id, crypto.randomUUID())).toBe(false);
    const conv = app.conversations!.create(f.users.owner.id);
    const uploadId = crypto.randomUUID();
    await postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip"), { uploadId });
    expect(app.files!.uploadTaken(f.users.owner.id, uploadId)).toBe(true);
    // Another user's files are theirs: the same id is free for them.
    expect(app.files!.uploadTaken(f.users.shared.id, uploadId)).toBe(false);
  });
});

describe("one intake for files and zips (review 1): the same early refusals, the same way", () => {
  it("type, name, upload id, a cancel on record, the declared length, no place left, no body: both routes answer alike", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const full = app.conversations!.create(f.users.owner.id);
    for (let i = 0; i < FILE_LIMITS.perConversation; i++)
      await upload(app, f.cookies.owner, full.id, `있던-${i}.txt`, text(String(i)));
    const cancelled = crypto.randomUUID();
    const cancelledZip = crypto.randomUUID();
    await cancel(app, f.cookies.owner, cancelled);
    await cancel(app, f.cookies.owner, cancelledZip);
    const post = (
      route: "files" | "zips",
      over: Record<string, string> = {},
      conversation = conv.id,
      body: Buffer | undefined = text("x"),
    ) =>
      app.inject({
        method: "POST",
        url: `/api/conversations/${conversation}/${route}`,
        headers: {
          ...WRITE,
          cookie: f.cookies.owner,
          "content-type": "application/octet-stream",
          "x-file-name": encodeURIComponent(route === "files" ? "메모.txt" : "묶음.zip"),
          "x-upload-id": crypto.randomUUID(),
          ...over,
        },
        ...(body ? { payload: body } : {}),
      });
    const cases: [string, (route: "files" | "zips") => ReturnType<typeof post>][] = [
      ["type", (r) => post(r, { "content-type": "text/plain" })],
      ["name", (r) => post(r, { "x-file-name": "" })],
      ["upload id", (r) => post(r, { "x-upload-id": "not-a-uuid" })],
      ["cancelled", (r) => post(r, { "x-upload-id": r === "files" ? cancelled : cancelledZip })],
      ["format", (r) => post(r, { "x-file-name": r === "files" ? "묶음.zip" : "메모.txt" })],
      [
        "declared length",
        (r) => post(r, { "content-length": String(FILE_LIMITS.bytes + 1) }, conv.id, Buffer.alloc(0)),
      ],
      ["no place", (r) => post(r, {}, full.id)],
      ["empty", (r) => post(r, {}, conv.id, Buffer.alloc(0))],
    ];
    for (const [what, send] of cases) {
      const a = await send("files");
      const b = await send("zips");
      expect(`${b.statusCode} ${b.json<{ error: string }>().error}`, what).toBe(
        `${a.statusCode} ${a.json<{ error: string }>().error}`,
      );
    }
    expect(app.files!.list(conv.id)).toEqual([]);
  });
});

describe("the receiver's deadline, turns and failures", () => {
  /** A zip received into a file of its own (the route's temporary file). */
  function received(dir: string, body: Buffer = fixture("c11-two.zip")) {
    const file = path.join(dir, crypto.randomUUID());
    fs.writeFileSync(file, body);
    return { zip: file, bytes: body.length };
  }

  it("60 seconds from when it was all received: past it before a turn, or after a run — nothing stored", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const dir = tmp();
    const base = { userId: f.users.owner.id, conversationId: conv.id };
    let clock = Date.now();
    const timeouts: number[] = [];
    let runs = 0;
    const late: UnzipRunner = async (job, o) => {
      runs++;
      timeouts.push(o.timeoutMs);
      const r = await inProcessUnzipper()(job, o);
      // The run took longer than its time.
      clock += ZIP_INTAKE.timeoutMs + 1;
      return r;
    };
    const intake = new ZipIntake({ dataDir, store: app.files!, runner: late, now: () => clock });
    // Received 61 seconds ago: no run at all.
    expect(
      await intake.take({
        ...base,
        uploadId: crypto.randomUUID(),
        ...received(dir),
        receivedAt: clock - 61_000,
      }),
    ).toEqual({
      ok: false,
      error: "zip_timeout",
    });
    expect(runs).toBe(0);
    // Received now: its first run (the list) gets what is left of the 60 s and ends past them — nothing more runs.
    expect(
      await intake.take({ ...base, uploadId: crypto.randomUUID(), ...received(dir), receivedAt: clock }),
    ).toEqual({
      ok: false,
      error: "zip_timeout",
    });
    expect(timeouts).toEqual([ZIP_INTAKE.timeoutMs]);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(workFolders(dataDir)).toEqual([]);
  });

  it("its 60 seconds start right after the body is in (review 3): the format check is the first step in them — past them there, zip_timeout, nothing stored", async () => {
    let clock = Date.now();
    let checks = 0;
    const { app, f, dataDir } = await newApp({
      zips: {
        now: () => clock,
        // The zip's first bytes looked at: the check took the whole 60 seconds and one millisecond.
        onFormatChecked: () => {
          checks++;
          clock += ZIP_INTAKE.timeoutMs + 1;
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const r = await postZip(app, f.cookies.owner, conv.id, fixture("c11-two.zip"));
    expect(`${r.statusCode} ${r.json<{ error: string }>().error}`).toBe("422 zip_timeout");
    expect(checks).toBe(1);
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(storedFiles(app, f.users.owner.id, conv.id)).toEqual([]);
    expect(workFolders(dataDir)).toEqual([]);
    // Within them, the same zip goes.
    clock = Date.now();
    const { app: app2, f: f2 } = await newApp({
      zips: { now: () => clock, onFormatChecked: () => (clock += 1) },
    });
    const conv2 = app2.conversations!.create(f2.users.owner.id);
    expect((await postZip(app2, f2.cookies.owner, conv2.id, fixture("c11-two.zip"))).statusCode).toBe(201);
  });

  it("two at a time: a third waits for a turn, and gives up when its 60 seconds are over", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    const dir = tmp();
    const base = { userId: f.users.owner.id, conversationId: conv.id };
    const waiting: (() => void)[] = [];
    let running = 0;
    let most = 0;
    const inProcess = inProcessUnzipper();
    // A zip's first run (its list) waits until released; its second goes at once — the turn is held through both.
    const held: UnzipRunner = (job, o) =>
      job.mode === "extract"
        ? inProcess(job, o)
        : new Promise((resolve) => {
            most = Math.max(most, ++running);
            waiting.push(() => {
              running--;
              void inProcess(job, o).then(resolve);
            });
          });
    const go = () => waiting.splice(0).forEach((release) => release());
    const intake = new ZipIntake({ dataDir, store: app.files!, runner: held });
    const take = (receivedAt = Date.now()) =>
      intake.take({ ...base, uploadId: crypto.randomUUID(), ...received(dir), receivedAt });
    const first = take();
    const second = take();
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    // Its 60 seconds end 150 ms from now, while both turns are taken: it never runs.
    expect(await take(Date.now() - ZIP_INTAKE.timeoutMs + 150)).toEqual({ ok: false, error: "zip_timeout" });
    expect(most).toBe(ZIP_INTAKE.concurrent);
    go();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    // The turns are free again: the next one runs at once.
    const fourth = take();
    await vi.waitFor(() => expect(waiting).toHaveLength(1));
    go();
    expect((await fourth).ok).toBe(true);
    expect(app.files!.list(conv.id)).toHaveLength(6);
    expect(workFolders(dataDir)).toEqual([]);
  });

  it("only entries left out, past its 60 seconds (review 1): zip_timeout — not zip_empty", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    let clock = Date.now();
    const inProcess = inProcessUnzipper();
    const slow: UnzipRunner = async (job, o) => {
      const r = await inProcess(job, o);
      clock += ZIP_INTAKE.timeoutMs + 1;
      return r;
    };
    const intake = new ZipIntake({ dataDir, store: app.files!, runner: slow, now: () => clock });
    const onlyLeftOut = makeZip([{ name: "d.exe", data: Buffer.from("MZ") }, { name: "h.txt" }]);
    expect(
      await intake.take({
        userId: f.users.owner.id,
        conversationId: conv.id,
        uploadId: crypto.randomUUID(),
        ...received(tmp(), onlyLeftOut),
        receivedAt: clock,
      }),
    ).toEqual({ ok: false, error: "zip_timeout" });
    expect(workFolders(dataDir)).toEqual([]);
  });

  it("its 60 seconds run out while a backup holds the write lock (review 1): nothing stored once the lock comes", async () => {
    const { app, f, dataDir } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    let clock = Date.now();
    const intake = new ZipIntake({
      dataDir,
      store: app.files!,
      runner: inProcessUnzipper(),
      now: () => clock,
    });
    const storing = vi.spyOn(app.files!, "addAll");
    let release!: () => void;
    const backup = app.fileWrites.exclusive(() => new Promise<void>((resolve) => (release = resolve)));
    const outcome = intake.take({
      userId: f.users.owner.id,
      conversationId: conv.id,
      uploadId: crypto.randomUUID(),
      ...received(tmp()),
      receivedAt: clock,
    });
    // At the store, waiting for the lock: then 60 s and 1 ms after it was received, the backup ends.
    await vi.waitFor(() => expect(storing).toHaveBeenCalledTimes(1));
    clock += ZIP_INTAKE.timeoutMs + 1;
    release();
    await backup;
    expect(await outcome).toEqual({ ok: false, error: "zip_timeout" });
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(storedFiles(app, f.users.owner.id, conv.id)).toEqual([]);
    expect(workFolders(dataDir)).toEqual([]);
  });

  it("its 60 seconds run out while its files are moved in (review 1): the moves undone, nothing stored", async () => {
    let clock = Date.now();
    const { app, f, dataDir } = await newApp({
      files: {
        zipFault: (at, index) => {
          if (at === "move" && index === 1) clock += ZIP_INTAKE.timeoutMs + 1;
        },
      },
    });
    const conv = app.conversations!.create(f.users.owner.id);
    const intake = new ZipIntake({
      dataDir,
      store: app.files!,
      runner: inProcessUnzipper(),
      now: () => clock,
    });
    expect(
      await intake.take({
        userId: f.users.owner.id,
        conversationId: conv.id,
        uploadId: crypto.randomUUID(),
        ...received(tmp()),
        receivedAt: clock,
      }),
    ).toEqual({ ok: false, error: "zip_timeout" });
    expect(app.files!.list(conv.id)).toEqual([]);
    expect(storedFiles(app, f.users.owner.id, conv.id)).toEqual([]);
    expect(workFolders(dataDir)).toEqual([]);
  });

  for (const mixed of [false, true])
    it(`its 60 seconds run out while the names left out are made ready (review 2, ${mixed ? "with a file to take" : "only entries left out"}): zip_timeout, nothing stored`, async () => {
      const { app, f, dataDir } = await newApp();
      const conv = app.conversations!.create(f.users.owner.id);
      let clock = Date.now();
      let named = 0;
      const intake = new ZipIntake({
        dataDir,
        store: app.files!,
        runner: inProcessUnzipper(),
        now: () => clock,
        // The tenth name made ready takes the zip past its 60 seconds.
        onLeftOutName: () => {
          if (++named === 10) clock += ZIP_INTAKE.timeoutMs + 1;
        },
      });
      const leftOut = Array.from({ length: 30 }, (_, k): Entry => ({
        name: `d${k}.exe`,
        data: Buffer.from("MZ"),
      }));
      expect(
        await intake.take({
          userId: f.users.owner.id,
          conversationId: conv.id,
          uploadId: crypto.randomUUID(),
          ...received(tmp(), makeZip(mixed ? [OK_ENTRY, ...leftOut] : leftOut)),
          receivedAt: clock,
        }),
      ).toEqual({ ok: false, error: "zip_timeout" });
      expect(named).toBe(10);
      expect(app.files!.list(conv.id)).toEqual([]);
      expect(storedFiles(app, f.users.owner.id, conv.id)).toEqual([]);
      expect(workFolders(dataDir)).toEqual([]);
    });

  it("an upload id is looked up by both columns of its index, each way (review 2): never the user's other files", async () => {
    const { db } = await newApp();
    const plan = (
      db.$client.prepare(`EXPLAIN QUERY PLAN ${UPLOAD_TAKEN_SQL}`).all("u", "x", "u", "x:", "x;") as {
        detail: string;
      }[]
    ).map((r) => r.detail);
    expect(plan.filter((d) => d.startsWith("SEARCH files"))).toEqual([
      expect.stringMatching(/INDEX files_user_upload_idx \(user_id=\? AND upload_id=\?\)$/),
      expect.stringMatching(/INDEX files_user_upload_idx \(user_id=\? AND upload_id>\? AND upload_id<\?\)$/),
    ]);
  });

  for (const step of ["move", "commit"] as const)
    it(`a store that fails once (${step}): no row, no file, no work folder left — and the same zip goes next time`, async () => {
      let fail = true;
      const { app, f, dataDir } = await newApp({
        files: {
          zipFault: (at, index) => {
            if (fail && at === step && (step === "commit" || index === 3)) {
              fail = false;
              throw new Error("disk full");
            }
          },
        },
      });
      const conv = app.conversations!.create(f.users.owner.id);
      const r = await postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"));
      expect(r.statusCode).toBe(500);
      expect(app.files!.list(conv.id)).toEqual([]);
      expect(storedFiles(app, f.users.owner.id, conv.id)).toEqual([]);
      expect(workFolders(dataDir)).toEqual([]);
      const again = await postZip(app, f.cookies.owner, conv.id, fixture("c7.zip"));
      expect(again.statusCode).toBe(201);
      expect(app.files!.list(conv.id)).toHaveLength(6);
      expect(storedFiles(app, f.users.owner.id, conv.id)).toHaveLength(6);
    });

  it("a work folder an earlier process left is removed at start (the data folder's own database)", async () => {
    const dataDir = path.join(tmp(), "data");
    const config = loadConfig({
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      MASTER_KEY_PATH: path.join(path.dirname(dataDir), "keys", "master.key"),
      BACKUP_DIR: path.join(path.dirname(dataDir), "backups"),
      ISOLATION_IN_PROCESS_FOR_TESTS: "1",
    });
    const storage = initStorage(config);
    const left = path.join(storagePaths(dataDir).zipScratch, crypto.randomUUID());
    fs.mkdirSync(path.join(left, "out"), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(left, "out", "0"), "x");
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime());
    const app = await buildApp(config, {
      db: storage.db,
      masterKey: storage.masterKey,
      runtimes,
      logStream: logCapture().stream,
    });
    closers.push(async () => {
      await app.close();
      storage.db.$client.close();
    });
    expect(workFolders(dataDir)).toHaveLength(1);
    await app.ready();
    expect(workFolders(dataDir)).toEqual([]);
  });
});

describe("the run: what it may touch, and what its answer may say", () => {
  it("sandboxed: reads the one zip; the list writes nothing, the extract only its out folder; no network, no environment but its switch", () => {
    const list: UnzipJob = { mode: "list", path: "/z/in/archive.zip", bytes: 10 };
    const extract: UnzipJob = { ...list, mode: "extract", out: "/z/out", take: [0, 2] };
    for (const [job, write] of [
      [list, []],
      [extract, ["/z/out"]],
    ] as const) {
      const o = unzipRunOptions(job, 42_000, "/node");
      expect(o).toMatchObject({
        command: "/node",
        read: ["/z/in/archive.zip"],
        write,
        network: "none",
        noFlagChanges: true,
        env: { AGENTLEE_UNZIP_WORKER: "1" },
        timeoutMs: 42_000,
      });
      expect(JSON.parse(o.stdin)).toEqual(job);
    }
  });

  it("its outcomes: killed for time, memory or output, aborted, not started, an answer that cannot be read", async () => {
    const result = (r: Partial<RunResult>) => async () =>
      ({ code: 0, stdout: "", stderr: "", ...r }) as RunResult;
    const job: UnzipJob = { mode: "list", path: "x", bytes: 1 };
    const o = { timeoutMs: 1000, signal: new AbortController().signal };
    expect(await sandboxedUnzipper(result({ killed: "timeout" }))(job, o)).toEqual({
      ok: false,
      code: "timeout",
    });
    expect(await sandboxedUnzipper(result({ killed: "memory" }))(job, o)).toEqual({
      ok: false,
      code: "limit",
    });
    expect(await sandboxedUnzipper(result({ killed: "output" }))(job, o)).toEqual({
      ok: false,
      code: "limit",
    });
    expect(await sandboxedUnzipper(result({ killed: "aborted" }))(job, o)).toEqual({
      ok: false,
      code: "aborted",
    });
    expect(await sandboxedUnzipper(result({ killed: "escaped" }))(job, o)).toEqual({
      ok: false,
      code: "unavailable",
    });
    expect(await sandboxedUnzipper(async () => Promise.reject(new Error("no sandbox")))(job, o)).toEqual({
      ok: false,
      code: "unavailable",
    });
    expect(await sandboxedUnzipper(result({ stdout: "{oops" }))(job, o)).toEqual({
      ok: false,
      code: "unreadable",
    });
  });

  it("an answer is read strictly for its run: a list of places once each with sizes the reader allows; written: exactly what was asked", () => {
    const list: UnzipJob = { mode: "list", path: "x", bytes: 1 };
    const extract: UnzipJob = { mode: "extract", path: "x", bytes: 1, out: "y", take: [0, 2] };
    const answer = (job: UnzipJob, r: unknown) => readUnzipAnswer(JSON.stringify(r), job);
    const unreadable = { ok: false, code: "unreadable" };
    expect(
      answer(list, {
        ok: true,
        entries: [
          { i: 0, name: "a.txt", size: 3 },
          { i: 2, name: "b.exe", size: 0 },
        ],
      }).ok,
    ).toBe(true);
    for (const bad of [
      [{ i: -1, name: "a.txt", size: 3 }],
      [{ i: "0", name: "a.txt", size: 3 }],
      [{ i: 0, name: 7, size: 3 }],
      [{ i: 0, name: "a.txt", size: 256 * MB + 1 }],
      [
        { i: 0, name: "a.txt", size: 3 },
        { i: 0, name: "b.txt", size: 3 },
      ],
    ])
      expect(answer(list, { ok: true, entries: bad }), JSON.stringify(bad)).toEqual(unreadable);
    expect(
      answer(extract, {
        ok: true,
        written: [
          { i: 0, bytes: 3 },
          { i: 2, bytes: 5 },
        ],
      }).ok,
    ).toBe(true);
    for (const bad of [
      [{ i: 0, bytes: 3 }],
      [
        { i: 0, bytes: 3 },
        { i: 1, bytes: 3 },
      ],
      [
        { i: 0, bytes: 3 },
        { i: 0, bytes: 3 },
      ],
      [
        { i: 0, bytes: 0 },
        { i: 2, bytes: 3 },
      ],
      [
        { i: 0, bytes: FILE_LIMITS.bytes + 1 },
        { i: 2, bytes: 3 },
      ],
    ])
      expect(answer(extract, { ok: true, written: bad }), JSON.stringify(bad)).toEqual(unreadable);
    expect(answer(list, { ok: true, written: [] })).toEqual(unreadable);
    expect(answer(list, { ok: false, code: "extract_zip_invalid", reason: "crc" })).toEqual({
      ok: false,
      code: "extract_zip_invalid",
      reason: "crc",
    });
  });

  it("what the app takes is decided here by the shared rules (review 1), never by a rule of the worker's", () => {
    const cases: [string, number, unknown][] = [
      ["보고서.PDF", 3, { kind: "pdf" }],
      ["폴더/사진.JPEG", 3, { kind: "jpg" }],
      ["archive.tar.md", 3, { kind: "md" }],
      ["회의.MOV", 3, { kind: "mp4" }],
      ["d.exe", 3, { skip: "unsupported" }],
      ["README", 3, { skip: "unsupported" }],
      [".pdf", 3, { skip: "unsupported" }],
      ["안.ZIP", 3, { skip: "nested" }],
      ["빈.exe", 0, { skip: "unsupported" }],
      ["빈.txt", 0, { skip: "empty" }],
      ["큰.txt", FILE_LIMITS.bytes + 1, { skip: "too_large" }],
      ["딱.txt", FILE_LIMITS.bytes, { kind: "txt" }],
    ];
    for (const [name, size, want] of cases) expect(entryVerdict({ name, size }), name).toEqual(want);
    // The worker's list says names and sizes only — no kind, no verdict.
    return unzip({ mode: "list" }, { buffer: fixture("c8.zip") }).then((r) => {
      const entries: object[] | undefined = r.entries;
      if (!Array.isArray(entries)) throw new Error("the worker gave no list");
      for (const e of entries) expect(Object.keys(e).sort()).toEqual(["i", "name", "size"]);
    });
  });

  it.skipIf(process.platform !== "darwin")(
    "in the macOS sandbox: the same list and the same files as in process; a name out of the archive and a lying header refused",
    async () => {
      const both = async (body: Buffer, runner: UnzipRunner) => {
        const dir = tmp();
        fs.mkdirSync(path.join(dir, "in"));
        fs.mkdirSync(path.join(dir, "out"));
        const file = path.join(dir, "in", "archive.zip");
        fs.writeFileSync(file, body);
        const o = { timeoutMs: 30_000, signal: new AbortController().signal };
        const list = await runner({ mode: "list", path: file, bytes: body.length }, o);
        if (!list.ok || !("entries" in list)) return { list };
        const take = list.entries.filter((e) => "kind" in entryVerdict(e)).map((e) => e.i);
        const got = await runner(
          { mode: "extract", path: file, bytes: body.length, out: path.join(dir, "out"), take },
          o,
        );
        return { list, got, written: fs.readdirSync(path.join(dir, "out")).sort() };
      };
      const sandboxed = await both(fixture("c8.zip"), sandboxedUnzipper());
      expect(sandboxed).toEqual(await both(fixture("c8.zip"), inProcessUnzipper()));
      expect(sandboxed.got?.ok).toBe(true);
      expect((await both(fixture("path.zip"), sandboxedUnzipper())).list).toEqual({
        ok: false,
        code: "extract_path_escape",
        reason: "path",
      });
      expect((await both(fixture("bomb.zip"), sandboxedUnzipper())).got).toEqual({
        ok: false,
        code: "extract_too_large",
        reason: "bomb",
      });
      expect((await both(fixture("zip64.zip"), sandboxedUnzipper())).list).toEqual({
        ok: false,
        code: "extract_zip_invalid",
        reason: "zip64",
      });
    },
    60_000,
  );
});

describe("who may, and what is logged", () => {
  it("a shared viewer of the conversation: 403, no file", async () => {
    const { app, f } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    shareWithShared(f, conv.id);
    const r = await postZip(app, f.cookies.shared, conv.id, fixture("c7.zip"));
    expect(r.statusCode).toBe(403);
    expect((await postZip(app, f.cookies.stranger, conv.id, fixture("c7.zip"))).statusCode).toBe(403);
    expect(app.files!.list(conv.id)).toEqual([]);
  });

  it("logs a fixed code and two counts only — never a name, a size, a time or any content", async () => {
    const { app, f, log } = await newApp();
    const conv = app.conversations!.create(f.users.owner.id);
    await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([
        { name: "이름-NAME-MARK.txt", data: text("CONTENT-MARK") },
        { name: "남는-NAME-MARK.exe", data: Buffer.from("MZ CONTENT-MARK") },
      ]),
      { name: "묶음-NAME-MARK.zip" },
    );
    await postZip(
      app,
      f.cookies.owner,
      conv.id,
      makeZip([OK_ENTRY, { name: "../NAME-MARK.txt", data: text("x") }]),
    );
    const events = log.filter((l) => l.msg === "file.zip");
    expect(events.map((e) => [e.zipCode, e.received, e.skipped])).toEqual([
      ["zip_ok", 1, 1],
      ["zip_path", undefined, undefined],
    ]);
    const base = new Set(["level", "time", "pid", "hostname", "reqId", "msg"]);
    expect(
      events.map((e) =>
        Object.keys(e)
          .filter((k) => !base.has(k))
          .sort(),
      ),
    ).toEqual([["received", "skipped", "zipCode"], ["zipCode"]]);
    const all = JSON.stringify(log);
    expect(all).not.toContain("NAME-MARK");
    expect(all).not.toContain("CONTENT-MARK");
    expect([...LOGGABLE_ZIP_CODES].sort()).toEqual([...ZIP_CODES].sort());
  });
});
