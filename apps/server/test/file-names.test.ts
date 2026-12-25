import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, DOC_LIMITS, FILE_LIMITS, type Run, type UploadedFile } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { workFolders, type AudioRunner } from "../src/audio/runner.js";
import { AudioFallbackSwitch, AudioTranscriber } from "../src/audio/service.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { inProcessDocRunner } from "../src/docgen/runner.js";
import { DocGenService } from "../src/docgen/service.js";
import { storeRefusal } from "../src/files/routes.js";
import { maskedName, type FileStore } from "../src/files/store.js";
import { inProcessUnzipper, ZIP_INTAKE, ZipIntake, zipFileNames } from "../src/files/zip.js";
import { PythonScratchpad } from "../src/python/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownSecrets, TAIL_MIN } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import {
  acrossTheCut,
  addedRows,
  holdFileWrites,
  holdsPart,
  storedName,
  syntheticSecret,
} from "./helpers/stored-name.js";

/**
 * The names files are stored under (#406): the store alone masks them — the name as it came, then as it was shaped —
 * inside the file-write lock, in the step that inserts the row. Every case looks at `files.name` in the database and
 * at the row the store returned, never only at an answer (answers mask the name again), and asks whether a value is in
 * it: a failure prints no value.
 */

vi.setConfig({ testTimeout: 20_000 });
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const WRITE = { host: "localhost:3000", origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const M4A = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypM4A "), Buffer.alloc(512)]);
const FILL_FORM = fs.readFileSync(path.resolve(import.meta.dirname, "../../../fixtures/xlsx/fill-form.xlsx"));

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-names-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function start() {
  const dataDir = path.join(tmp(), "data");
  const clock = { t: Date.now() };
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime());
  const db = createTestDb();
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: dataDir,
    MASTER_KEY_PATH: path.join(tmp(), "master.key"),
    ISOLATION_IN_PROCESS_FOR_TESTS: "1",
  });
  const app = await buildApp(config, {
    db,
    runtimes,
    runs: { flushMs: 0 },
    logStream: fs.createWriteStream("/dev/null"),
    files: { now: () => clock.t },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const owner = f.users.owner.id;
  const headers = { ...WRITE, cookie: f.cookies.owner };
  const conv = app.conversations!.create(owner).id;
  const post = (kind: "files" | "zips", name: string, payload: Buffer, uploadId = crypto.randomUUID()) =>
    app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/${kind}`,
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": uploadId,
      },
      payload,
    });
  /** The scope of a run in the conversation, its message sent with `fileIds` — as a tool called in it gets. */
  const scopeOf = async (fileIds: string[] = []) => {
    const r = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/messages`,
      headers: { ...headers, "content-type": "application/json" },
      payload: { text: "안녕", ...(fileIds.length ? { fileIds } : {}) },
    });
    expect(r.statusCode).toBe(201);
    const runId = r.json<{ run: Run }>().run.id;
    await vi.waitFor(() => expect(app.runs!.get(runId)!.endedAt).not.toBeNull(), { timeout: 10_000 });
    // Still going, as a run is while its tool works.
    db.$client.prepare("UPDATE runs SET ended_at = NULL WHERE id = ?").run(runId);
    return { userId: owner, conversationId: conv, runId };
  };
  /** A file uploaded and sent, and that message's scope. */
  const sent = async (name: string, body: Buffer) => {
    const r = await post("files", name, body);
    expect(r.statusCode).toBe(201);
    const { id } = r.json<UploadedFile>();
    return { id, scope: await scopeOf([id]) };
  };
  const listed = async () =>
    (await app.inject({ url: `/api/conversations/${conv}/files`, headers })).json<{ items: UploadedFile[] }>()
      .items;
  const cancel = (uploadId: string) =>
    app.inject({ method: "DELETE", url: `/api/uploads/${uploadId}`, headers });
  const onDisk = () => {
    const dir = app.files!.storeDir(owner, conv);
    return dir && fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
  };
  const added = addedRows(app.files!);
  closers.push(added.restore);
  return {
    app,
    db,
    dataDir,
    clock,
    owner,
    conv,
    post,
    scopeOf,
    sent,
    listed,
    cancel,
    onDisk,
    added: added.rows,
  };
}
type T = Awaited<ReturnType<typeof start>>;

/** A synthetic value, forgotten at the end; `text`: another shape of one. */
function value(text = syntheticSecret()): string {
  closers.push(() => knownSecrets.remove(text));
  return text;
}
const random = () => crypto.randomBytes(8).toString("hex");

async function zipOf(names: readonly string[]): Promise<Buffer> {
  const z = new JSZip();
  for (const [k, name] of names.entries()) z.file(name, `내용 ${k}\n`);
  return z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/** The tools that store a file, each called at its own entry: `work` runs while the tool is at work. */
type Call = (work: () => void) => Promise<{ ok: boolean }>;
const docs = (t: T, work: () => void) =>
  new DocGenService({
    db: t.db,
    files: () => t.app.files,
    runner: async (job) => {
      work();
      return inProcessDocRunner()(job);
    },
    fileFor: (_scope, id) => t.app.files!.get(id),
  });
const TOOLS = {
  "a document's title": async (t: T, raw: string): Promise<Call> => {
    const scope = await t.scopeOf();
    const blocks = [{ type: "paragraph", text: "본문" }];
    return (work) => docs(t, work).create(scope as never, { kind: "docx", title: raw, blocks });
  },
  "a document's file name": async (t: T, raw: string): Promise<Call> => {
    const scope = await t.scopeOf();
    const input = {
      kind: "docx",
      title: "보고서",
      fileName: raw,
      blocks: [{ type: "paragraph", text: "본문" }],
    };
    return (work) => docs(t, work).create(scope as never, input);
  },
  "a filled workbook": async (t: T, raw: string): Promise<Call> => {
    const { id, scope } = await t.sent(raw, FILL_FORM);
    const sheets = [{ sheet: "sheet-1", blocks: [{ start: "AB2", rows: [["값"]] }] }];
    return (work) => docs(t, work).fill(scope as never, { fileId: id, sheets });
  },
  "a file Python wrote": async (t: T, raw: string): Promise<Call> => {
    const scope = await t.scopeOf();
    return (work) =>
      new PythonScratchpad({
        db: t.db,
        dataDir: t.dataDir,
        files: () => t.app.files,
        state: () => ({
          state: "available",
          env: { runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" } },
        }),
        runner: async (job) => {
          const file = path.join(job.workdir, raw);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, "a,b\n");
          work();
          return {
            ok: true,
            report: {
              status: "ok",
              exitCode: 0,
              stdout: "",
              stdoutChars: 0,
              stderr: "",
              stderrChars: 0,
            } as never,
          };
        },
      }).run(scope as never, { code: "1" });
  },
  "a transcript": async (t: T, raw: string): Promise<Call> => {
    const { id, scope } = await t.sent(raw, M4A);
    return (work) => {
      const runner = {
        async convert(job: { workdir: string }) {
          const wav = path.join(workFolders(job.workdir).out, "audio.wav");
          fs.mkdirSync(path.dirname(wav), { recursive: true });
          fs.writeFileSync(wav, "x");
          work();
          return { ok: true, wav, seconds: 3 };
        },
        diarize: async () => ({ ok: false, code: "audio_failed" }),
        transcribe: async () => ({ ok: true, segments: [{ start: 0, end: 3, text: "안녕하세요" }] }),
      } as unknown as AudioRunner;
      return new AudioTranscriber({
        db: t.db,
        dataDir: t.dataDir,
        files: () => t.app.files,
        runner,
        state: () => ({ state: "available", env: {} as never }),
        fallback: { switch: new AudioFallbackSwitch() },
      }).run(scope as never, { fileId: id });
    };
  },
} satisfies Record<string, (t: T, raw: string) => Promise<Call>>;

/** When the value is registered: `rescrubbed` — its rescrub ran to its end before the row went in; else none ran. */
const WHENS = ["while the tool works", "while the store waits, rescrubbed", "while the store waits"] as const;

/** Registers `secret` while the store waits for the file-write lock a backup holds, then lets the backup go. */
async function whileWaiting<R>(t: T, secret: string, rescrubbed: boolean, go: () => Promise<R>): Promise<R> {
  const lock = holdFileWrites(t.app.fileWrites);
  const answer = go();
  await lock.waiting();
  knownSecrets.add(secret, { fresh: !rescrubbed });
  if (rescrubbed) await t.app.storedRescrub!.idle();
  await lock.release();
  return await answer;
}

/** The last `n` rows: the name each was stored under and the name of the row the store returned hold no part. */
function expectNoPart(t: T, secret: string, n = 1): void {
  const rows = t.added.slice(-n);
  expect(rows).toHaveLength(n);
  for (const [k, row] of rows.entries()) {
    const kept = storedName(t.db, row.id) ?? "";
    expect.soft(holdsPart(row.name, secret), `row ${k} as returned holds a part of the value`).toBe(false);
    expect.soft(holdsPart(kept, secret), `row ${k} as stored holds a part of the value`).toBe(false);
    expect.soft(row.name.includes(KNOWN_PLACEHOLDER), `row ${k} as returned is masked`).toBe(true);
    expect.soft(kept.includes(KNOWN_PLACEHOLDER), `row ${k} as stored is masked`).toBe(true);
    expect.soft(Array.from(kept).length).toBeLessThanOrEqual(FILE_LIMITS.nameChars);
  }
}

describe("C1 · C2: a value registered before the row goes in, for every tool that stores a file", () => {
  /** A value the tool's own cut goes through, `at` characters before its end. */
  const cutAt = (limit: number, secret: string, ext = "") => "가".repeat(limit - 10) + secret + ext;
  const CASES: [keyof typeof TOOLS, string, (secret: string) => string, (() => string)?][] = [
    ["a document's title", "across the tool's cut", (s) => cutAt(DOC_LIMITS.fileName, s)],
    [
      "a document's file name",
      "of characters a file name cannot have",
      (s) => `키 ${s}`,
      () => `${random()}:${random()}?${random()}`,
    ],
    ["a filled workbook", "across the tool's cut", (s) => cutAt(DOC_LIMITS.fileName - 5, s, ".xlsx")],
    ["a filled workbook", "of which its name holds the start only", (s) => `명단-${s.slice(0, 30)}.xlsx`],
    [
      "a file Python wrote",
      "across a folder's and a file's name",
      (s) => `${s}.csv`,
      () => `${random()}/${random()}`,
    ],
    [
      "a file Python wrote",
      "with a control character",
      (s) => `표-${s}.csv`,
      () => `${random()}\u0001${random()}`,
    ],
    ["a transcript", "in the recording's name", (s) => `회의-${s}.m4a`],
    ["a transcript", "cut when it was uploaded", (s) => acrossTheCut(s, ".m4a")],
  ];
  for (const [tool, what, nameWith, shape] of CASES)
    it.each(WHENS)(`${tool}: a value ${what}, registered %s`, async (when) => {
      const t = await start();
      const secret = value(shape?.());
      const call = await TOOLS[tool](t, nameWith(secret));
      const r =
        when === "while the tool works"
          ? await call(() => knownSecrets.add(secret, { fresh: true }))
          : await whileWaiting(t, secret, when.endsWith("rescrubbed"), () => call(() => undefined));
      expect(r.ok).toBe(true);
      expectNoPart(t, secret);
    });

  it.each(WHENS)(
    "a document's title: a longer value around one already known, registered %s",
    async (when) => {
      const t = await start();
      const inner = value();
      const outer = value(`${random()}-${inner}-${random()}`);
      knownSecrets.add(inner, { fresh: true });
      const call = await TOOLS["a document's title"](t, `키 ${outer}`);
      const r =
        when === "while the tool works"
          ? await call(() => knownSecrets.add(outer, { fresh: true }))
          : await whileWaiting(t, outer, when.endsWith("rescrubbed"), () => call(() => undefined));
      expect(r.ok).toBe(true);
      expectNoPart(t, outer);
    },
  );

  it("controls: registered before the call it is masked too; after the row went in, the rescrub masks it", async () => {
    const t = await start();
    const before = value();
    knownSecrets.add(before, { fresh: true });
    await (
      await TOOLS["a file Python wrote"](t, `표-${before}.csv`)
    )(() => undefined);
    expectNoPart(t, before);
    const after = value();
    await (
      await TOOLS["a file Python wrote"](t, `표-${after}.csv`)
    )(() => undefined);
    const { id } = t.added.at(-1)!;
    expect(holdsPart(storedName(t.db, id)!, after)).toBe(true);
    knownSecrets.add(after);
    await t.app.storedRescrub!.idle();
    expect(holdsPart(storedName(t.db, id)!, after)).toBe(false);
  });

  it("a transcript's own title has no value known when it is written", async () => {
    const t = await start();
    const secret = value();
    const call = await TOOLS["a transcript"](t, acrossTheCut(secret, ".m4a"));
    await call(() => knownSecrets.add(secret, { fresh: true }));
    const text = fs.readFileSync(t.app.files!.pathOf(t.app.files!.get(t.added.at(-1)!.id)!), "utf8");
    expect(holdsPart(text, secret)).toBe(false);
    expect(text.split("\n")[0]!.includes(KNOWN_PLACEHOLDER)).toBe(true);
  });

  it("a value the shaping puts together is masked in the finished name", () => {
    // The name as it came does not hold it: a control character in it, a suffix the tool adds.
    const [joined, suffixed] = [value(), value(`${random().slice(0, TAIL_MIN - 1)} (채움).xlsx`)];
    knownSecrets.add(joined, { fresh: true });
    knownSecrets.add(suffixed, { fresh: true });
    const split = `${joined.slice(0, 20)}\u0007${joined.slice(20)}.txt`;
    expect(maskedName(split)).toBe(`${KNOWN_PLACEHOLDER}.txt`);
    const stem = suffixed.replace(" (채움).xlsx", "");
    expect(maskedName(stem)).toBe(stem);
    expect(maskedName(`명단-${stem}`, "file", (n) => `${n} (채움).xlsx`)).toBe(`명단-${KNOWN_PLACEHOLDER}`);
  });
});

describe("C1 · C2: a zip's files", () => {
  it.each(["before the zip", "while the store waits, rescrubbed", "while the store waits", "after"] as const)(
    "two files, a value in each name, registered %s",
    async (when) => {
      const t = await start();
      const secret = value();
      const body = await zipOf([`a/회의-${secret}.txt`, `b/표-${secret}.csv`]);
      const go = () => t.post("zips", "묶음.zip", body);
      if (when === "before the zip") knownSecrets.add(secret, { fresh: true });
      const waits = when.startsWith("while");
      const r = waits ? await whileWaiting(t, secret, when.endsWith("rescrubbed"), go) : await go();
      expect(r.statusCode).toBe(201);
      if (when !== "after") return expectNoPart(t, secret, 2);
      knownSecrets.add(secret);
      await t.app.storedRescrub!.idle();
      for (const row of t.added) expect(holdsPart(storedName(t.db, row.id)!, secret)).toBe(false);
    },
  );

  it("names that end in a value's start meet once masked: numbered, different, and none of them keeps it", async () => {
    const t = await start();
    const secret = value();
    knownSecrets.add(secret, { fresh: true });
    const part = secret.slice(0, 30);
    const r = await t.post(
      "zips",
      "묶음.zip",
      await zipOf([`a/${part}.txt`, `b/${part}.txt`, `c/${part}.txt`]),
    );
    expect(r.statusCode).toBe(201);
    expectNoPart(t, secret, 3);
    expect(t.added.map((x) => storedName(t.db, x.id))).toEqual([
      `${KNOWN_PLACEHOLDER}.txt`,
      `${KNOWN_PLACEHOLDER} (2).txt`,
      `${KNOWN_PLACEHOLDER} (3).txt`,
    ]);
    // Shorter than the rule's `TAIL_MIN`, it can be any word's: left as it is, as everywhere.
    const short = secret.slice(0, TAIL_MIN - 1);
    expect(zipFileNames([`${short}.txt`])).toEqual([`${short}.txt`]);
  });
});

describe("C2: an uploaded file and a zip's, a value whose shape cleaning a name changes", () => {
  const SHAPES = {
    "with a control character": () => `${random()}\u0001${random()}`,
    "with a slash": () => `${random()}/${random()}`,
  };
  for (const [what, shape] of Object.entries(SHAPES))
    it.each(["files", "zips"] as const)(
      `${what}: none of it in the row, the answer or the list (%s)`,
      async (kind) => {
        const t = await start();
        const secret = value(shape());
        knownSecrets.add(secret, { fresh: true });
        const name = `키-${secret}.txt`;
        const r =
          kind === "files"
            ? await t.post("files", name, Buffer.from("메모\n"))
            : await t.post("zips", "묶음.zip", await zipOf([name]));
        expect(r.statusCode).toBe(201);
        expectNoPart(t, secret);
        const answered =
          kind === "files" ? r.json<UploadedFile>() : r.json<{ files: UploadedFile[] }>().files[0]!;
        const want = storedName(t.db, answered.id);
        expect(want).toBe(`키-${KNOWN_PLACEHOLDER}.txt`);
        expect(answered.name).toBe(want);
        expect((await t.listed()).map((x) => x.name)).toEqual([want]);
      },
    );

  it("registered after the rows went in, no rescrub yet: the list masks it", async () => {
    const t = await start();
    const secret = value();
    expect((await t.post("files", `하나-${secret}.txt`, Buffer.from("메모\n"))).statusCode).toBe(201);
    expect((await t.post("zips", "묶음.zip", await zipOf([`둘-${secret}.txt`]))).statusCode).toBe(201);
    knownSecrets.add(secret, { fresh: true });
    const names = (await t.listed()).map((x) => x.name);
    expect(names).toHaveLength(2);
    expect(names.map((n) => holdsPart(n, secret))).toEqual([false, false]);
  });
});

describe("C3: what stays as it was", () => {
  const long = "가".repeat(190);
  const NAMES: [keyof typeof TOOLS, string, string][] = [
    ["a document's title", " 3분기: 매출/비용 *초안*. ", "3분기 매출 비용 초안.docx"],
    ["a document's file name", "보고서.pdf", "보고서.docx"],
    ["a document's file name", "???", "document.docx"],
    ["a filled workbook", "폴더/7월 명단.xlsx", "7월 명단 (채움).xlsx"],
    ["a filled workbook", `${long}.xlsx`, `${"가".repeat(115)} (채움).xlsx`],
    ["a file Python wrote", "결과/7월 합계.csv", "7월 합계.csv"],
    ["a transcript", "주간 회의.v2.m4a", "주간 회의.v2-대본.md"],
  ];
  it.each(NAMES)("%s without a value: %j is stored as %j", async (tool, raw, want) => {
    const t = await start();
    expect((await (await TOOLS[tool](t, raw))(() => undefined)).ok).toBe(true);
    expect(t.added.at(-1)!.name).toBe(want);
    expect(storedName(t.db, t.added.at(-1)!.id)).toBe(want);
  });

  it("an uploaded file's and a zip's names without a value; a name with nothing left", async () => {
    const t = await start();
    const names = ["폴더/7월 합계.csv", "README.md", `${"나".repeat(250)}.txt`];
    const want = ["7월 합계.csv", "README.md", `${"나".repeat(196)}.txt`];
    for (const n of names) expect((await t.post("files", n, Buffer.from("메모\n"))).statusCode).toBe(201);
    expect((await t.post("zips", "묶음.zip", await zipOf(names))).statusCode).toBe(201);
    expect(t.added.map((x) => storedName(t.db, x.id))).toEqual([...want, ...want]);
    for (const n of ["", " ", "폴더/", "\u0007"]) {
      expect(maskedName(n)).toBe("file");
      expect(maskedName(n, "document.md")).toBe("document.md");
    }
    expect(maskedName("README")).toBe("README");
  });

  it("a file Python wrote but could not store keeps the name it was listed by", async () => {
    const t = await start();
    for (let k = 0; k < FILE_LIMITS.perConversation; k++)
      expect((await t.post("files", `${k}.txt`, Buffer.from("메모\n"))).statusCode).toBe(201);
    const r = await (await TOOLS["a file Python wrote"](t, "결과/합계.csv"))(() => undefined);
    expect(r).toMatchObject({
      output: { files: [], skipped: [{ name: "합계.csv", reason: "conversation_full" }] },
    });
  });

  it("a made file's time is when the store was asked, not when a backup let it in", async () => {
    const t = await start();
    const asked = t.clock.t;
    const call = await TOOLS["a file Python wrote"](t, "합계.csv");
    const lock = holdFileWrites(t.app.fileWrites);
    const r = call(() => undefined);
    await lock.waiting();
    t.clock.t += 45_000;
    await lock.release();
    expect((await r).ok).toBe(true);
    expect(t.added.at(-1)!.createdAt).toBe(asked);
    const kept = t.db.$client
      .prepare("SELECT created_at AS at FROM files WHERE id = ?")
      .get(t.added.at(-1)!.id);
    expect(kept).toEqual({ at: asked });
  });
});

describe("C3: a zip's time and places, its names now made inside the lock", () => {
  /** Two entries taken by an intake on the test's clock; `naming` runs as the store asks for their names. */
  async function take(t: T, o: { lock?: () => Promise<void>; naming?: () => void; uploadId?: string } = {}) {
    let named = 0;
    // The app's own store, its `names` seen as it asks for them.
    const store = Object.create(t.app.files!, {
      addAll: {
        value: (input: Parameters<FileStore["addAll"]>[0]) =>
          t.app.files!.addAll({
            ...input,
            names: () => {
              named++;
              o.naming?.();
              return input.names();
            },
          }),
      },
    }) as FileStore;
    const zip = path.join(tmp(), "in.zip");
    const body = await zipOf(["하나.txt", "둘.txt"]);
    fs.writeFileSync(zip, body);
    const intake = new ZipIntake({
      dataDir: t.dataDir,
      store,
      runner: inProcessUnzipper(),
      now: () => t.clock.t,
    });
    const lock = o.lock ? holdFileWrites(t.app.fileWrites) : undefined;
    const outcome = intake.take({
      userId: t.owner,
      conversationId: t.conv,
      uploadId: o.uploadId ?? crypto.randomUUID(),
      zip,
      bytes: body.length,
      receivedAt: t.clock.t,
    });
    if (lock) {
      await lock.waiting();
      await o.lock!();
      await lock.release();
    }
    return { outcome: await outcome, named };
  }
  const fill = async (t: T) => {
    for (let k = 0; k < FILE_LIMITS.perConversation - 1; k++)
      expect((await t.post("files", `${k}.txt`, Buffer.from("메모\n"))).statusCode).toBe(201);
  };
  const late = (t: T) => void (t.clock.t += ZIP_INTAKE.timeoutMs + 1);

  it("past its 60 seconds behind a backup and no room: zip_timeout, no name made, nothing stored", async () => {
    const t = await start();
    await fill(t);
    const r = await take(t, { lock: async () => late(t) });
    expect(r).toEqual({ outcome: { ok: false, error: "zip_timeout" }, named: 0 });
    expect([t.app.files!.list(t.conv).length, t.onDisk()]).toEqual([19, 19]);
  });

  it("in time and no room: zip_no_room before any name is made", async () => {
    const t = await start();
    await fill(t);
    const r = await take(t, { naming: () => late(t) });
    expect(r).toEqual({
      outcome: { ok: false, error: "zip_no_room", remaining: 1, entries: 2 },
      named: 0,
    });
    expect([t.app.files!.list(t.conv).length, t.onDisk()]).toEqual([19, 19]);
  });

  it("in time and its upload id used already: invalid_request before any name is made", async () => {
    const t = await start();
    const uploadId = crypto.randomUUID();
    expect((await t.post("files", "먼저.txt", Buffer.from("메모\n"), uploadId)).statusCode).toBe(201);
    const named = vi.fn(() => late(t));
    const refused = await take(t, { uploadId, naming: named }).catch((e: unknown) => e);
    // As the zip route answers it.
    expect(storeRefusal(refused)).toBe("invalid_request");
    expect(named).not.toHaveBeenCalled();
    expect([t.app.files!.list(t.conv).map((x) => x.name), t.onDisk()]).toEqual([["먼저.txt"], 1]);
  });

  it("past its 60 seconds behind a backup and its upload id used already: zip_timeout", async () => {
    const t = await start();
    const uploadId = crypto.randomUUID();
    expect((await t.post("files", "먼저.txt", Buffer.from("메모\n"), uploadId)).statusCode).toBe(201);
    const r = await take(t, { uploadId, lock: async () => late(t) });
    expect(r).toEqual({ outcome: { ok: false, error: "zip_timeout" }, named: 0 });
    expect([t.app.files!.list(t.conv).length, t.onDisk()]).toEqual([1, 1]);
  });

  it("room, its 60 seconds over as the names are made: zip_timeout, nothing stored", async () => {
    const t = await start();
    const r = await take(t, { naming: () => late(t) });
    expect(r).toEqual({ outcome: { ok: false, error: "zip_timeout" }, named: 1 });
    expect([t.app.files!.list(t.conv).length, t.onDisk()]).toEqual([0, 0]);
  });

  it("its files' time is when the store was asked, in the zip's order", async () => {
    const t = await start();
    const asked = t.clock.t;
    const r = await take(t, { lock: async () => void (t.clock.t += 45_000) });
    expect(r).toMatchObject({ outcome: { ok: true }, named: 1 });
    expect(t.app.files!.list(t.conv).map((x) => [x.name, x.createdAt])).toEqual([
      ["하나.txt", asked],
      ["둘.txt", asked + 1],
    ]);
  });
});

describe("C3: cancelled while the store waits for the file-write lock", () => {
  for (const kind of ["files", "zips"] as const)
    it.each(["the store", "the cancel"] as const)(
      `${kind}: %s waits first — no row, file or record is left`,
      async (first) => {
        const t = await start();
        const uploadId = crypto.randomUUID();
        const body = kind === "files" ? Buffer.from("메모\n") : await zipOf(["하나.txt", "둘.txt"]);
        const store = () => t.post(kind, kind === "files" ? "메모.txt" : "묶음.zip", body, uploadId);
        const lock = holdFileWrites(t.app.fileWrites);
        const one = first === "the store" ? store() : t.cancel(uploadId);
        await lock.waiting(1);
        const two = first === "the store" ? t.cancel(uploadId) : store();
        await lock.waiting(2);
        await lock.release();
        const [a, b] = await Promise.all([one, two]);
        const [stored, cancelled] = first === "the store" ? [a, b] : [b, a];
        expect(cancelled.statusCode).toBe(200);
        // Stored first: the rows were there and the answer has them, then the cancel deleted them. Cancelled first:
        // refused, no row was ever made.
        if (first === "the store") expect(stored.statusCode).toBe(201);
        else expect([stored.statusCode, stored.json()]).toEqual([409, { error: "upload_cancelled" }]);
        const made = first === "the cancel" ? 0 : kind === "files" ? 1 : 2;
        expect(t.added).toHaveLength(made);
        expect([t.app.files!.list(t.conv).length, t.onDisk()]).toEqual([0, 0]);
        expect(t.db.$client.prepare("SELECT count(*) AS n FROM upload_cancellations").get()).toEqual({
          n: 0,
        });
      },
    );
});
