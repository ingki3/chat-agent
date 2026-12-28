import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, type Conversation, type Message, type Run, type Share } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, runMigrations } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { acrossTheCut, holdsPart, storedName, syntheticSecret } from "./helpers/stored-name.js";

/**
 * A fork's file copies (#382): the bytes are copied to `uploads-tmp/` off the event loop, outside the file-write lock;
 * then the share is read again and everything is stored in one step — from that last read, or not at all. The copy is
 * held or failed through `fs.write` (told by its 1 MB buffer). What a fork holds is shares.test.ts's to check.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

type AnyFn = (...args: unknown[]) => void;
const ofCopy = (args: unknown[]) => Buffer.isBuffer(args[1]) && args[1].length === 1024 * 1024;

/** Holds every copy at its first write: `waitHeld` once one is there, on with `release()`. */
function holdCopy() {
  const real = fs.write as unknown as AnyFn;
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const held = new Promise<"held">((r) => (reached = () => r("held")));
  vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
    if (!ofCopy(args)) return real(...args);
    reached();
    void gate.then(() => real(...args));
  }) as unknown as typeof fs.write);
  /** Not for ever when the fork ends without a held copy. */
  const waitHeld = async (fork: Promise<unknown>) =>
    expect(await Promise.race([held, fork.then(() => "ended without a held copy")])).toBe("held");
  return { waitHeld, release };
}

const HEADERS = { host: "localhost:3000", origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

/** One key for a data folder's first and second start. */
const masterKey = crypto.randomBytes(32);

async function boot(dataDir: string) {
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ script: (i) => [{ text: `답: ${i.text}` }] }));
  const db = openDb(path.join(dataDir, "agentlee.db"));
  runMigrations(db);
  const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
    db,
    masterKey,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    extract: { runner: async () => ({ ok: false, code: "extract_unsupported" }) },
  });
  let closed: Promise<unknown> | undefined;
  const close = () => (closed ??= app.close());
  closers.push(close);
  return { app, db, close };
}

/** The owner's conversation with one sent file (`a.txt`), shared with the family. */
async function world(mode: "live" | "snapshot" = "live") {
  const dataDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-fork-copy-")));
  closers.push(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { app, db, close } = await boot(dataDir);
  const f = await createFamily(app);
  await app.ready();
  const as =
    (cookie: string) =>
    (method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload: object = {}) =>
      app.inject({
        method,
        url,
        headers: { ...HEADERS, cookie },
        ...(method === "GET" ? {} : { payload }),
      });
  const owner = as(f.cookies.owner);
  const viewer = as(f.cookies.shared);
  const c = app.conversations!.create(f.users.owner.id, { title: "원본" });
  const ended = (run: Run) => vi.waitFor(() => expect(app.runs!.get(run.id)!.endedAt).not.toBeNull(), 10_000);
  /** Sends a message with one file, and waits for its reply. */
  const say = async (text: string, name: string, body: string) => {
    const tmp = app.files!.tempFile();
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    const file = await app.files!.add({
      userId: f.users.owner.id,
      conversationId: c.id,
      uploadId: crypto.randomUUID(),
      name,
      kind: "txt",
      bytes: Buffer.byteLength(body),
      sha256: sha(body),
      tmp,
    });
    const r = await owner("POST", `/api/conversations/${c.id}/messages`, { text, fileIds: [file.id] });
    expect(r.statusCode, r.body).toBe(201);
    const sent = r.json<{ message: Message; assistant: Message; run: Run }>();
    await ended(sent.run);
    return { file, user: sent.message, assistant: sent.assistant };
  };
  const edit = async (messageId: string, text: string) => {
    const r = await owner("POST", `/api/conversations/${c.id}/messages/${messageId}/edit`, {
      lastSeq: 9999,
      text,
    });
    expect(r.statusCode, r.body).toBe(200);
    await ended(r.json<{ run: Run }>().run);
  };
  const first = await say("하나", "a.txt", "첫째");
  const shared = await owner("POST", `/api/conversations/${c.id}/shares`, {
    target: { audience: "family" },
    mode,
    ...(mode === "snapshot" ? { boundaryMessageId: first.assistant.id } : {}),
  });
  expect(shared.statusCode, shared.body).toBe(201);
  const share = shared.json<Share>();
  const forkUrl = `/api/shares/${share.id}/fork`;
  const fork = () => viewer("POST", forkUrl);
  /** The id of the fork a 201 answer holds. */
  const made = (r: { statusCode: number; body: string }) => {
    expect(r.statusCode, r.body).toBe(201);
    return (JSON.parse(r.body) as { conversation: Conversation }).conversation.id;
  };
  const temps = () => {
    const dir = path.join(dataDir, "uploads-tmp");
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
  };
  const forks = () =>
    db.$client.prepare("select id from conversations where kind = 'fork'").all() as { id: string }[];
  /** All a fork could leave: its conversations, its temporary files, the forker's file folder. */
  const left = () => ({
    forks: forks().length,
    temps: temps(),
    folder: fs.existsSync(path.join(dataDir, "files", f.users.shared.id)),
  });
  const bodies = (id: string) =>
    Object.fromEntries(
      app.files!.list(id).map((x) => [x.name, fs.readFileSync(app.files!.pathOf(x), "utf8")]),
    );
  return {
    ...{ app, db, close, f, owner, viewer, c, say, edit, first, share, forkUrl, fork, made },
    ...{ temps, forks, left, bodies, dataDir },
  };
}
type World = Awaited<ReturnType<typeof world>>;
const NOTHING = { forks: 0, temps: [], folder: false };

/** The fork over a real connection (one a client can break), and the answer's status. */
async function overHttp(w: World) {
  await w.app.listen({ port: 0, host: "127.0.0.1" });
  let req!: http.ClientRequest;
  const status = new Promise<number | "broken">((resolve) => {
    req = http.request(
      {
        host: "127.0.0.1",
        port: (w.app.server.address() as AddressInfo).port,
        path: w.forkUrl,
        method: "POST",
        agent: false,
        headers: {
          ...HEADERS,
          cookie: w.f.cookies.shared,
          "content-type": "application/json",
          "content-length": 2,
        },
      },
      (res) => res.resume().on("end", () => resolve(res.statusCode!)),
    );
    req.on("error", () => resolve("broken"));
    req.end("{}");
  });
  return { status, req };
}

describe("a fork while its files are copied (#382)", () => {
  it("C1: other requests are answered before the copy ends; the copy is a new 0600 file of the forker", async () => {
    const w = await world();
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    expect((await w.viewer("GET", "/api/health")).statusCode).toBe(200);
    expect(w.forks()).toEqual([]); // nothing of the fork is stored yet
    h.release();
    const id = w.made(await r);
    expect(w.bodies(id)).toEqual({ "a.txt": "첫째" });
    const [copy] = w.app.files!.list(id);
    const st = fs.statSync(w.app.files!.pathOf(copy!));
    expect(st.mode & 0o777).toBe(0o600);
    expect(st.ino).not.toBe(fs.statSync(w.app.files!.pathOf(w.first.file)).ino);
    expect(copy!.userId).toBe(w.f.users.shared.id);
    expect(w.temps()).toEqual([]);
  });

  it("C2: a file that cannot be opened and one with other bytes are left out — each tried once, no temporary file left", async () => {
    const w = await world();
    const gone = (await w.say("둘", "gone.txt", "둘째")).file;
    const other = (await w.say("셋", "other.txt", "셋째")).file;
    fs.rmSync(w.app.files!.pathOf(gone));
    fs.writeFileSync(w.app.files!.pathOf(other), "다른"); // as many bytes: only the hash tells
    const opened = vi.spyOn(w.app.files!, "open");
    const id = w.made(await w.fork());
    expect(w.bodies(id)).toEqual({ "a.txt": "첫째" });
    for (const f of [w.first.file, gone, other])
      expect(opened.mock.calls.filter(([row]) => row.id === f.id).length, f.name).toBe(1);
    expect(w.temps()).toEqual([]);
  });

  it("C2: two forks at once are two whole forks", async () => {
    const w = await world();
    const h = holdCopy();
    const both = [w.fork(), w.fork()];
    await h.waitHeld(Promise.race(both));
    await vi.waitFor(() => expect(w.temps()).toHaveLength(2));
    h.release();
    const ids = (await Promise.all(both)).map(w.made);
    expect(new Set(ids).size).toBe(2);
    for (const id of ids) expect(w.bodies(id)).toEqual({ "a.txt": "첫째" });
    expect(w.temps()).toEqual([]);
  });

  const away = (w: World) =>
    w.owner("PATCH", `/api/shares/${w.share.id}`, {
      target: { audience: "users", userIds: [w.f.users.stranger.id] },
    });
  it.each<[string, (w: World) => Promise<{ statusCode: number }>]>([
    ["the share is revoked", (w) => w.owner("DELETE", `/api/shares/${w.share.id}`)],
    ["the share goes to someone else", away],
    ["the original is deleted", (w) => w.owner("DELETE", `/api/conversations/${w.c.id}`)],
    [
      "the owner is deactivated",
      async (w) => {
        w.db.$client.prepare("update users set active = 0 where id = ?").run(w.f.users.owner.id);
        return { statusCode: 200 };
      },
    ],
  ])("C3: %s meanwhile → 403, nothing left", async (_what, change) => {
    const w = await world();
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    expect((await change(w)).statusCode).toBe(200);
    h.release();
    expect((await r).statusCode).toBe(403);
    expect(w.left()).toEqual(NOTHING);
  });

  it("C3: what counts is the access when it is stored: taken away and given back meanwhile → the fork is made", async () => {
    const w = await world();
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    expect((await away(w)).statusCode).toBe(200);
    const back = await w.owner("PATCH", `/api/shares/${w.share.id}`, { target: { audience: "family" } });
    expect(back.statusCode).toBe(200);
    h.release();
    expect(w.bodies(w.made(await r))).toEqual({ "a.txt": "첫째" });
  });

  it("C4: a live share — a file sent meanwhile is copied too, one an edit cut off is not", async () => {
    const w = await world();
    const cut = await w.say("둘", "b.txt", "둘째");
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    // The edit starts the conversation over from its first message: the second one, with its file, is off the list.
    await w.edit(w.first.user.id, "고친 하나");
    await w.say("셋", "c.txt", "셋째");
    h.release();
    const id = w.made(await r);
    expect(w.bodies(id)).toEqual({ "a.txt": "첫째", "c.txt": "셋째" });
    const texts = JSON.stringify(w.app.conversations!.messages(id, { limit: 100 }).map((m) => m.parts));
    expect(texts).toContain("고친 하나");
    expect(texts).not.toContain(cut.file.id);
    expect(w.temps()).toEqual([]);
  });

  it("C4: a share up to a message — the list it was given stays, whatever is sent or edited meanwhile", async () => {
    const w = await world("snapshot");
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    await w.edit(w.first.user.id, "고친 하나");
    await w.say("둘", "b.txt", "둘째");
    h.release();
    const id = w.made(await r);
    expect(w.bodies(id)).toEqual({ "a.txt": "첫째" });
    expect(
      JSON.stringify(w.app.conversations!.messages(id, { limit: 100 }).map((m) => m.parts)),
    ).not.toContain("고친 하나");
  });

  it("C4: a secret registered meanwhile is in no stored text or file name of the copy", async () => {
    const w = await world();
    const secret = syntheticSecret();
    closers.push(() => knownSecrets.remove(secret));
    await w.say(`값은 ${secret} 입니다`, `${secret}.txt`, "둘째");
    const long = acrossTheCut(secret, ".txt");
    const { file: cut } = await w.say("셋", long, "셋째");
    expect(holdsPart(storedName(w.db, cut.id)!, secret)).toBe(true);
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    knownSecrets.add(secret, { fresh: true }); // no rescrub: the original's rows still hold it
    h.release();
    const id = w.made(await r);
    // The rows themselves: an answer masks them again.
    const names = w.app.files!.list(id).map((x) => storedName(w.db, x.id)!);
    expect(names.some((n) => holdsPart(n, secret))).toBe(false);
    expect(names.sort()).toEqual(
      ["a.txt", `${KNOWN_PLACEHOLDER}.txt`, long.replace(secret, KNOWN_PLACEHOLDER)].sort(),
    );
    const rows = JSON.stringify(
      w.db.$client.prepare("select * from messages where conversation_id = ?").all(id),
    );
    expect(rows.includes(secret)).toBe(false);
    expect(rows).toContain(KNOWN_PLACEHOLDER);
  });

  it("C5: a full disk → 500 and nothing left; asked again, it is made", async () => {
    const w = await world();
    const real = fs.write as unknown as AnyFn;
    const full = vi.spyOn(fs, "write").mockImplementation(((...args: unknown[]) => {
      if (!ofCopy(args)) return real(...args);
      const e = Object.assign(new Error("ENOSPC: no space left on device, write"), {
        code: "ENOSPC",
        syscall: "write",
      });
      setImmediate(() => (args.at(-1) as (e: Error) => void)(e));
    }) as unknown as typeof fs.write);
    expect((await w.fork()).statusCode).toBe(500);
    expect(w.left()).toEqual(NOTHING);
    full.mockRestore();
    expect(w.bodies(w.made(await w.fork()))).toEqual({ "a.txt": "첫째" });
  });

  it("C5: the database fails after the files were moved → 500 and nothing left", async () => {
    const w = await world();
    w.db.$client.exec(
      "create trigger t_fail before insert on forks begin select raise(abort, 'synthetic'); end",
    );
    expect((await w.fork()).statusCode).toBe(500);
    expect(w.left()).toEqual(NOTHING);
  });

  it.each(["EEXIST", "EMFILE"])(
    "C5: a temporary file it could not make (%s) is someone else's: left as it is",
    async (code) => {
      const w = await world();
      const theirs = w.app.files!.tempFile();
      fs.writeFileSync(theirs, "남의 파일");
      vi.spyOn(w.app.files!, "tempFile").mockReturnValue(theirs);
      if (code === "EMFILE") {
        const real = fs.openSync;
        vi.spyOn(fs, "openSync").mockImplementation((file, ...rest) => {
          if (file !== theirs) return real(file, ...rest);
          throw Object.assign(new Error("EMFILE: too many open files, open"), { code, syscall: "open" });
        });
      }
      expect((await w.fork()).statusCode).toBe(500);
      expect(w.left()).toEqual({ ...NOTHING, temps: [path.basename(theirs)] });
      expect(fs.readFileSync(theirs, "utf8")).toBe("남의 파일");
    },
  );

  it("C5: a temporary file that cannot be removed does not fail a stored fork; the next start removes it", async () => {
    const w = await world();
    const other = (await w.say("둘", "b.txt", "둘째")).file;
    fs.writeFileSync(w.app.files!.pathOf(other), "다른");
    const real = fs.rmSync;
    const stuck = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
      if (String(p).endsWith(".part")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      real(p, o);
    });
    expect(w.bodies(w.made(await w.fork()))).toEqual({ "a.txt": "첫째" });
    expect(w.temps()).toHaveLength(1);
    stuck.mockRestore();
    await w.close();
    await (await boot(w.dataDir)).app.ready();
    await vi.waitFor(() => expect(w.temps()).toEqual([]));
  });

  it("C5: once stored it is made: its text extraction not queued → still 201, one fork; the next start queues it", async () => {
    const w = await world();
    await w.say("둘", "b.txt", "둘째");
    w.db.$client.exec(
      "create trigger t_fail before insert on file_extracts begin select raise(abort, 'synthetic'); end",
    );
    const id = w.made(await w.fork());
    expect(w.forks()).toEqual([{ id }]);
    expect(w.bodies(id)).toEqual({ "a.txt": "첫째", "b.txt": "둘째" });
    w.db.$client.exec("drop trigger t_fail");
    await w.close();
    const again = await boot(w.dataDir);
    const queued = () =>
      again.db.$client
        .prepare(
          "select count(*) as n from file_extracts e join files f on f.id = e.file_id where f.conversation_id = ?",
        )
        .get(id);
    expect(queued()).toEqual({ n: 0 });
    await again.app.ready();
    expect(queued()).toEqual({ n: 2 });
  });

  it("C5: a backup during the copy does not wait for it, and sees nothing of the fork in the store", async () => {
    const w = await world();
    const h = holdCopy();
    const r = w.fork();
    await h.waitHeld(r);
    const seen = await Promise.race([
      w.app.fileWrites.exclusive(() => ({ ...w.left(), temps: w.temps().length })),
      new Promise((ok) => setTimeout(() => ok("the backup waited"), 2000)),
    ]);
    expect(seen).toEqual({ ...NOTHING, temps: 1 });
    h.release();
    expect(w.bodies(w.made(await r))).toEqual({ "a.txt": "첫째" });
  });

  it("C5: a shutdown waits for a fork under way: it ends whole", async () => {
    const w = await world();
    const h = holdCopy();
    const { status } = await overHttp(w);
    await h.waitHeld(status);
    let closed = false;
    const closing = w.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 200));
    expect(closed).toBe(false);
    h.release();
    expect(await status).toBe(201);
    await closing;
    expect(w.temps()).toEqual([]);
    const after = openDb(path.join(w.dataDir, "agentlee.db"));
    closers.push(() => after.$client.close());
    const kept = after.$client
      .prepare(
        "select f.name from files f join conversations c on c.id = f.conversation_id where c.kind = 'fork'",
      )
      .all();
    expect(kept).toEqual([{ name: "a.txt" }]);
  });

  it("C5: the client goes away during the copy: one whole fork, no temporary file", async () => {
    const w = await world();
    const h = holdCopy();
    const { status, req } = await overHttp(w);
    await h.waitHeld(status);
    req.destroy();
    expect(await status).toBe("broken");
    h.release();
    await vi.waitFor(() => expect(w.forks()).toHaveLength(1));
    await vi.waitFor(() => expect(w.temps()).toEqual([]));
    expect(w.bodies(w.forks()[0]!.id)).toEqual({ "a.txt": "첫째" });
  });
});
