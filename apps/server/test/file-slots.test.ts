import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CSRF_HEADER,
  DOC_TOO_MANY_FILES_HINT,
  FILE_LIMITS,
  type FileKind,
  type MessagePart,
  type Run,
  type UploadedFile,
} from "@agentlee/shared";
import { DOC_CREATE_TOOL } from "@agentlee/mcp-tools/docgen";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, type Db } from "../src/db/client.js";
import { inProcessDocRunner } from "../src/docgen/runner.js";
import { inProcessExtractor, NO_TEXT_KINDS, type ExtractRunner } from "../src/files/extract.js";
import type { PythonEnv } from "../src/python/packages.js";
import type { PythonReport, PythonRunner } from "../src/python/runner.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, type FakeScript } from "../src/runtime/fake.js";
import { DOC_FIXTURE } from "../src/runtime/fake-docs.js";
import { adts } from "./helpers/adts.js";
import { createFamily } from "./helpers/permission-matrix.js";

vi.setConfig({ testTimeout: 60_000 });

/**
 * #340: a conversation's 20 file places and the files the agent makes. A full conversation — normal or forked —
 * refuses every way of adding a file, and the document tools say so in fixed words (C3, C8). A made file's text is
 * read like an upload's, with no file tool and no restart (C4); every other made kind ends in a final state, and the
 * kinds without text never start the extractor (C5); a made file stored right before a stop is read at the next start
 * (C6).
 */
type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const FIX = path.resolve(import.meta.dirname, "../../../fixtures");
const WORKBOOK = () => fs.readFileSync(path.join(FIX, "xlsx/fill-form.xlsx"));

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-slots-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The standard extractor in this process, without OCR (the text of pictures is not what these tests are about). */
const STANDARD = () => inProcessExtractor(() => ({ available: false, reason: "not used in these tests" }));

/** An extractor that records the kinds it was started for. */
function counting(inner: ExtractRunner) {
  const kinds: string[] = [];
  const runner: ExtractRunner = async (job) => {
    kinds.push(job.file.kind);
    return inner(job);
  };
  return { runner, kinds };
}

/** A python that is never started: each call writes `py.outputs` into its working folder and reports success. */
const FAKE_ENV: PythonEnv = { runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" } };
const PY_OK: PythonReport = {
  status: "ok",
  exitCode: 0,
  errorType: null,
  traceback: null,
  stdout: "",
  stdoutChars: 0,
  stderr: "",
  stderrChars: 0,
};

/**
 * The turns of these tests — real calls of our MCP tools with the run's token: `/doc <kind>` (doc_create of the fixed
 * report), `/fill <fileId>` (xlsx_fill of one cell of the fixture workbook), `/py` (python_run).
 */
const script: FakeScript = (input) => {
  const text = input.text.trim();
  const doc = /^\/doc (docx|xlsx|pptx|pdf)$/.exec(text);
  if (doc)
    return [
      {
        call: "doc_create",
        input: { kind: doc[1]!, title: DOC_FIXTURE.title, blocks: DOC_FIXTURE.blocks as unknown[] },
      },
      { text: "만들었어요" },
    ];
  const fill = /^\/fill (\S+)$/.exec(text);
  if (fill)
    return [
      {
        call: "xlsx_fill",
        input: {
          fileId: fill[1]!,
          sheets: [{ sheet: "sheet-1", blocks: [{ start: "AB2", rows: [["채움"]] }] }],
        },
      },
      { text: "채웠어요" },
    ];
  if (text === "/py") return [{ call: "python_run", input: { code: "print('ok')" } }, { text: "돌렸어요" }];
  return [{ text: "네" }];
};

async function start(o: { db?: Db; dataDir?: string; extract?: ExtractRunner; family?: boolean } = {}) {
  const dataDir = o.dataDir ?? path.join(tmp(), "data");
  const registry = new RuntimeRegistry();
  registry.register(new FakeRuntime({ script, runTools: true }));
  const db = o.db ?? createTestDb();
  const py = { outputs: {} as Record<string, string> };
  const pyRunner: PythonRunner = async (job) => {
    for (const [name, text] of Object.entries(py.outputs))
      fs.writeFileSync(path.join(job.workdir, name), text);
    return { ok: true, report: PY_OK };
  };
  const app = await buildApp(
    loadConfig({
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      MASTER_KEY_PATH: path.join(path.dirname(dataDir), "master.key"),
    }),
    {
      db,
      logger: false,
      runtimes: registry,
      runs: { flushMs: 0 },
      docs: { runner: inProcessDocRunner() },
      extract: { runner: o.extract ?? STANDARD() },
      python: { runner: pyRunner, state: () => ({ state: "available", env: FAKE_ENV }) },
    },
  );
  closers.push(() => app.close());
  return { app, db, dataDir, py };
}

async function withFamily(o: Parameters<typeof start>[0] = {}) {
  const t = await start(o);
  const f = await createFamily(t.app);
  const { app } = t;
  const api = (cookie: string, method: "POST" | "GET", url: string, payload?: unknown) =>
    app.inject({
      method,
      url,
      headers: { ...WRITE, cookie, ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const send = async (cookie: string, conversationId: string, text: string, fileIds?: string[]) => {
    const res = await api(cookie, "POST", `/api/conversations/${conversationId}/messages`, {
      text,
      ...(fileIds ? { fileIds } : {}),
    });
    expect(res.statusCode, res.body).toBe(201);
    return waitRun(app, (res.json() as { run: Run }).run.id);
  };
  const uploadRaw = (cookie: string, conversationId: string, name: string, body: Buffer | string) =>
    app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/files`,
      headers: {
        ...WRITE,
        cookie,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: Buffer.from(body),
    });
  const upload = async (cookie: string, conversationId: string, name: string, body: Buffer | string) => {
    const r = await uploadRaw(cookie, conversationId, name, body);
    expect(r.statusCode, r.body).toBe(201);
    return r.json<UploadedFile>();
  };
  return { ...t, f, api, send, uploadRaw, upload };
}

async function waitRun(app: App, id: string) {
  for (let i = 0; i < 3000; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      const results = parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
      return { run: r, parts, results };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

/** A file the agent made, stored the way every maker stores one (`addGenerated`), with these bytes. */
async function addMade(
  app: App,
  at: { userId: string; conversationId: string; messageId: string },
  kind: FileKind,
  bytes: Buffer,
) {
  const store = app.files!;
  const file = store.tempFile();
  fs.writeFileSync(file, bytes, { flag: "wx", mode: 0o600 });
  return store.addGenerated({
    ...at,
    name: `만든 파일.${kind}`,
    kind,
    bytes: bytes.length,
    sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
    tmp: file,
  });
}

/** A reply of the owner's new conversation to link made files to. */
function reply(app: App, userId: string) {
  const c = app.conversations!.create(userId);
  const m = app.conversations!.append(c.id, {
    role: "assistant",
    parts: [{ type: "text", text: "만들었어요" }],
  });
  return { userId, conversationId: c.id, messageId: m.id };
}

describe("C3 · C8 a full conversation — normal or forked — refuses every way of adding a file", () => {
  it("20 files: an upload, doc_create, xlsx_fill and python_run are all refused, the document tools with the fixed hint; the counts stay", async () => {
    const t = await withFamily();
    const owner = t.f.cookies.owner;
    const c = t.app.conversations!.create(t.f.users.owner.id);
    // 20 files, all sent with one message (a fork copies every one of them): the workbook and 19 notes.
    const book = await t.upload(owner, c.id, "명단.xlsx", WORKBOOK());
    const notes: UploadedFile[] = [];
    for (let i = 1; i < FILE_LIMITS.perConversation; i++)
      notes.push(await t.upload(owner, c.id, `메모${i}.txt`, `메모 ${i}\n`));
    await t.send(owner, c.id, "자료 보냄", [book.id, ...notes.map((n) => n.id)]);
    expect(t.app.files!.placesTaken(c.id)).toBe(FILE_LIMITS.perConversation);
    const conversations = () =>
      (t.db.$client.prepare("SELECT count(*) AS n FROM conversations").get() as { n: number }).n;

    const refusedEverywhere = async (cookie: string, conversationId: string, workbookId: string) => {
      const before = conversations();
      // An upload: 409 too_many_files.
      const up = await t.uploadRaw(cookie, conversationId, "하나 더.txt", "x\n");
      expect([up.statusCode, up.json<{ error: string }>().error]).toEqual([409, "too_many_files"]);
      // doc_create and xlsx_fill: doc_too_many_files with its fixed hint (C8).
      for (const cmd of ["/doc docx", `/fill ${workbookId}`]) {
        const r = await t.send(cookie, conversationId, cmd);
        expect(r.results).toHaveLength(1);
        expect(r.results[0]).toMatchObject({
          isError: true,
          output: { error: "doc_too_many_files", hint: DOC_TOO_MANY_FILES_HINT },
        });
      }
      // python_run: its output is not stored (conversation_full), with the same hint (#351).
      t.py.outputs = { "결과.txt": "합계 1\n" };
      const py = await t.send(cookie, conversationId, "/py");
      expect(py.results).toHaveLength(1);
      expect(py.results[0]!.isError ?? false).toBe(false);
      expect(py.results[0]!.output).toMatchObject({
        files: [],
        skipped: [{ name: "결과.txt", reason: "conversation_full" }],
        hint: DOC_TOO_MANY_FILES_HINT,
      });
      expect(t.app.files!.count(conversationId)).toBe(FILE_LIMITS.perConversation);
      expect(conversations()).toBe(before);
    };
    await refusedEverywhere(owner, c.id, book.id);

    // Forked: the share's 20 files are copied into the forker's new conversation — full from its start.
    const share = await t.api(owner, "POST", `/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(share.statusCode, share.body).toBe(201);
    const fork = await t.api(
      t.f.cookies.shared,
      "POST",
      `/api/shares/${share.json<{ id: string }>().id}/fork`,
      {},
    );
    expect(fork.statusCode, fork.body).toBe(201);
    const forked = fork.json<{ conversation: { id: string } }>().conversation.id;
    const copies = t.app.files!.list(forked);
    expect(copies.length).toBe(FILE_LIMITS.perConversation);
    await refusedEverywhere(t.f.cookies.shared, forked, copies.find((x) => x.kind === "xlsx")!.id);
  });

  it("C8 · doc_create's description says a conversation holds 20 files, uploads and made files together", () => {
    expect(DOC_CREATE_TOOL.description).toContain(
      `a conversation holds at most ${FILE_LIMITS.perConversation} files — uploads and files made by tools together`,
    );
    expect(DOC_CREATE_TOOL.description).toContain("doc_too_many_files");
    // The hint promises no file: a schedule's next run only runs in a new conversation.
    expect(DOC_TOO_MANY_FILES_HINT).toContain("예약이면 다음 회차는 새 예약 대화에서 실행돼요");
  });
});

describe("C4 a made file's text is read like an upload's — no file tool, no restart", () => {
  it("doc_create (docx, xlsx, pptx, pdf), xlsx_fill and python_run (csv, txt, md): ok with text, as the same bytes uploaded", async () => {
    const t = await withFamily();
    const owner = t.f.cookies.owner;
    const c = t.app.conversations!.create(t.f.users.owner.id);
    for (const kind of ["docx", "xlsx", "pptx", "pdf"])
      expect((await t.send(owner, c.id, `/doc ${kind}`)).results[0]!.isError ?? false).toBe(false);
    const book = await t.upload(owner, c.id, "명단.xlsx", WORKBOOK());
    await t.send(owner, c.id, "이 엑셀을 채워 줘", [book.id]);
    expect((await t.send(owner, c.id, `/fill ${book.id}`)).results[0]!.isError ?? false).toBe(false);
    t.py.outputs = {
      "합계.csv": "항목,합계\n금액,1046000\n",
      "메모.txt": "가족 여행 경비 메모\n",
      "요약.md": "# 요약\n\n총 경비는 104만 6천 원이에요.\n",
    };
    expect((await t.send(owner, c.id, "/py")).results[0]!.isError ?? false).toBe(false);
    const made = t.app.files!.list(c.id).filter((f) => f.uploadId === null);
    expect(made.map((f) => f.kind).sort()).toEqual([
      "csv",
      "docx",
      "md",
      "pdf",
      "pptx",
      "txt",
      "xlsx",
      "xlsx",
    ]);
    // Nothing read them (no file tool, no restart) — their text is read all the same.
    await t.app.fileExtracts!.idle();
    // The same bytes uploaded to another conversation: what the standard extractor makes of them.
    const other = t.app.conversations!.create(t.f.users.owner.id);
    const twins = new Map<string, string>();
    for (const f of made)
      twins.set(f.id, (await t.upload(owner, other.id, f.name, fs.readFileSync(t.app.files!.pathOf(f)))).id);
    await t.app.fileExtracts!.idle();
    for (const f of made) {
      const mine = t.app.fileExtracts!.get(f.id);
      const twin = t.app.fileExtracts!.get(twins.get(f.id)!);
      expect([f.kind, mine?.status], f.name).toEqual([f.kind, "ok"]);
      expect(mine!.segments, f.name).toBeGreaterThan(0);
      expect(mine!.characters, f.name).toBeGreaterThan(0);
      expect([mine!.status, mine!.segments, mine!.characters], f.name).toEqual([
        twin!.status,
        twin!.segments,
        twin!.characters,
      ]);
      // The viewer opens it at once: no "reading…", the text is there.
      const view = await t.api(owner, "GET", `/api/files/${f.id}/view`);
      expect(view.statusCode, f.name).toBe(200);
      const body = view.json<{ extract: { status: string }; items: { text: string }[] }>();
      expect(body.extract.status, f.name).toBe("ok");
      expect(
        body.items.some((i) => i.text.trim().length > 0),
        f.name,
      ).toBe(true);
    }
  });
});

describe("C5 every other made kind ends in a final state — kinds without text never start the extractor", () => {
  it("md, png and jpg go to the extractor; webp, m4a, aac, mp3, wav and mp4 end as extract_unsupported without it", async () => {
    const seen = counting(STANDARD());
    const t = await withFamily({ extract: seen.runner });
    const at = reply(t.app, t.f.users.owner.id);
    const bytes: Record<string, Buffer> = {
      md: Buffer.from("# 회의 — 대본\n\n**[00:00:01] speaker_1:** 안녕하세요.\n"),
      png: fs.readFileSync(path.join(FIX, "extract/photo.png")),
      jpg: fs.readFileSync(path.join(FIX, "extract/photo.jpg")),
      // Synthetic bytes: the kind decides (no maker stores WAV — #340 계획 승인: tested through addGenerated).
      webp: Buffer.from("RIFF\x24\x00\x00\x00WEBPVP8 synthetic", "latin1"),
      m4a: Buffer.from("\x00\x00\x00\x18ftypM4A \x00\x00\x00\x00synthetic", "latin1"),
      aac: adts(200),
      mp3: Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00synthetic", "latin1"),
      wav: Buffer.from("RIFF\x24\x00\x00\x00WAVEfmt synthetic", "latin1"),
      mp4: Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x00\x00synthetic", "latin1"),
    };
    const rows = new Map<string, string>();
    for (const [kind, b] of Object.entries(bytes))
      rows.set(kind, (await addMade(t.app, at, kind as FileKind, b)).id);
    await t.app.fileExtracts!.idle();
    for (const [kind, id] of rows) {
      const e = t.app.fileExtracts!.get(id);
      expect(e, kind).toBeDefined();
      expect(e!.status, kind).not.toBe("pending");
    }
    expect(t.app.fileExtracts!.get(rows.get("md")!)).toMatchObject({ status: "ok" });
    for (const kind of NO_TEXT_KINDS)
      expect(t.app.fileExtracts!.get(rows.get(kind)!), kind).toMatchObject({
        status: "failed",
        code: "extract_unsupported",
      });
    // Only the kinds it can read started the extractor.
    expect([...seen.kinds].sort()).toEqual(["jpg", "md", "png"]);
    // The viewer says what it is at once — not "reading…" — for a video too.
    const view = await t.api(t.f.cookies.owner, "GET", `/api/files/${rows.get("mp4")}/view`);
    expect(view.json<{ extract: unknown }>().extract).toMatchObject({
      status: "failed",
      code: "extract_unsupported",
    });
  });
});

describe("C6 a made file stored right before a stop is read at the next start", () => {
  it("its callback failed (as if the process stopped): stored without an extraction row — the next start reads it", async () => {
    const db = createTestDb();
    const dataDir = path.join(tmp(), "data");
    const t = await withFamily({ db, dataDir });
    const at = reply(t.app, t.f.users.owner.id);
    // The callback that queues its text throws: the made file is stored all the same.
    t.app.files!.onGenerated(() => {
      throw new Error("stopped");
    });
    const row = await addMade(t.app, at, "txt", Buffer.from("경비 메모 — 숙박 480000\n"));
    expect(t.app.files!.get(row.id)).toMatchObject({ kind: "txt", uploadId: null });
    expect(t.app.fileExtracts!.get(row.id)).toBeUndefined();
    await t.app.close();
    // The next start, on the same data.
    const again = await start({ db, dataDir });
    await again.app.ready();
    await again.app.fileExtracts!.idle();
    expect(again.app.fileExtracts!.get(row.id)).toMatchObject({ status: "ok" });
    expect(again.app.fileExtracts!.get(row.id)!.characters).toBeGreaterThan(0);
  });
});

describe("the extraction queue leaves no file pending — a file queued as a drain ends (#340 review 1)", () => {
  /** Synthetic bytes of kinds without text: the queue settles them at once, without the extractor. */
  const MP3 = Buffer.from("ID3\x04\x00\x00\x00\x00\x00\x00synthetic", "latin1");
  const MP4 = Buffer.from("\x00\x00\x00\x18ftypisom\x00\x00\x00\x00synthetic", "latin1");
  async function until(ok: () => boolean, ms = 8000): Promise<void> {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  const stateOf = (app: App, id: string) => app.fileExtracts!.get(id)?.status ?? "pending";

  it("a made MP3, then one tick later a made MP4: both settled", async () => {
    const t = await withFamily();
    const at = reply(t.app, t.f.users.owner.id);
    const first = addMade(t.app, at, "mp3", MP3);
    await Promise.resolve();
    const second = addMade(t.app, at, "mp4", MP4);
    const rows = await Promise.all([first, second]);
    await t.app.fileExtracts!.idle();
    expect(rows.map((r) => stateOf(t.app, r.id))).toEqual(["failed", "failed"]);
    expect(t.app.fileExtracts!.get(rows[1].id)).toMatchObject({ code: "extract_unsupported" });
  });

  it("a made MP3, then one tick later a made TXT — and again with an MD: each one read", async () => {
    const t = await withFamily();
    const at = reply(t.app, t.f.users.owner.id);
    for (const [kind, text] of [
      ["txt", "경비 메모 — 숙박 480000\n"],
      ["md", "# 요약\n\n총 경비는 104만 6천 원\n"],
    ] as const) {
      const first = addMade(t.app, at, "mp3", MP3);
      await Promise.resolve();
      const second = addMade(t.app, at, kind, Buffer.from(text));
      const [, row] = await Promise.all([first, second]);
      await t.app.fileExtracts!.idle();
      expect(stateOf(t.app, row.id), kind).toBe("ok");
    }
  });

  it("behind a backup: a made MP3 and an uploaded TXT wait, then are stored — both settled, the upload read", async () => {
    const t = await withFamily();
    const owner = t.f.cookies.owner;
    const at = reply(t.app, t.f.users.owner.id);
    // The backup's hold of the file-write lock; its waiting writers are watched (the lock's own list, read-only).
    const waiting = () =>
      (t.app.fileWrites as unknown as { waitingWriters: unknown[] }).waitingWriters.length;
    let release!: () => void;
    const backup = t.app.fileWrites.exclusive(() => new Promise<void>((r) => (release = r)));
    const made = addMade(t.app, at, "mp3", MP3);
    const upload = t.uploadRaw(owner, at.conversationId, "메모.txt", "경비 메모\n");
    await until(() => waiting() === 2);
    release();
    await backup;
    const [row, up] = await Promise.all([made, upload]);
    expect(up.statusCode, up.body).toBe(201);
    await t.app.fileExtracts!.idle();
    expect(t.app.fileExtracts!.get(row.id)).toMatchObject({ status: "failed", code: "extract_unsupported" });
    expect(stateOf(t.app, up.json<UploadedFile>().id)).toBe("ok");
  });
});
