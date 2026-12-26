import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, expect } from "vitest";
import { CSRF_HEADER } from "@agentlee/shared";
import { buildApp, type BuildOptions } from "../../src/app.js";
import { initStorage } from "../../src/bootstrap.js";
import { loadConfig } from "../../src/config.js";
import { RuntimeFailure, RuntimeRegistry, type StartContext } from "../../src/runtime/adapter.js";
import { FakeRuntime } from "../../src/runtime/fake.js";

/**
 * A server on a real data folder with backups: what `backup.test.ts` and `backup-failing.test.ts` share. They are two
 * files because the values an app registers as secrets stay to the end of a file and slow its later tests (#407).
 * Everything in `closers` is closed after its test, the last one first.
 */

export type App = Awaited<ReturnType<typeof buildApp>>;
export const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

export const DAY = 86_400_000;
export const LOCAL = { host: "localhost:3000" };

export function tmp(): string {
  // realpath: macOS's /var → /private/var, so path checks compare like with like.
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-backup-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Fails a test unless the run's credential decrypts (wrong key → `runtime_auth`), and records what it got. */
class CredentialRuntime extends FakeRuntime {
  readonly secrets: string[] = [];
  resolveSecret: ((ctx: StartContext) => string | undefined) | undefined;
  constructor() {
    super({ needsConnection: true });
  }
  override async start(ctx: StartContext) {
    let secret: string | undefined;
    try {
      secret = this.resolveSecret?.(ctx);
    } catch {
      secret = undefined;
    }
    if (!secret) throw new RuntimeFailure("runtime_auth");
    this.secrets.push(secret);
    return super.start(ctx);
  }
}

function capture() {
  const lines: string[] = [];
  const stream = new Writable({ write: (c, _e, cb) => (lines.push(String(c)), cb()) });
  return {
    stream,
    records: () =>
      lines
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

/** A server on a real data folder (file database), like index.ts builds it. */
export async function start(o: {
  dataDir: string;
  keyPath: string;
  backupDir?: string;
  backup?: BuildOptions["backup"];
}) {
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: o.dataDir,
    MASTER_KEY_PATH: o.keyPath,
    ...(o.backupDir ? { BACKUP_DIR: o.backupDir } : {}),
  });
  const storage = initStorage(config);
  const runtime = new CredentialRuntime();
  const runtimes = new RuntimeRegistry();
  runtimes.register(runtime);
  const log = capture();
  const app = await buildApp(config, {
    db: storage.db,
    masterKey: storage.masterKey,
    logStream: log.stream,
    runtimes,
    runs: { flushMs: 0 },
    notifications: { sender: async () => {} },
    mcp: {
      runSkill: async (_skill, input) => {
        const text = String(input.text);
        return {
          ok: true,
          output: {
            characters: [...text].length,
            sha256: crypto.createHash("sha256").update(text, "utf8").digest("hex"),
            reversed: [...text].reverse().join(""),
          },
        };
      },
    },
    connectionTest: { timeoutMs: 5000 },
    ...(o.backup ? { backup: o.backup } : {}),
  });
  runtime.resolveSecret = (ctx) =>
    app.connections!.store.resolve(ctx.connectionId, app.users!.byId(ctx.userId), "claude-code", {
      test: true,
      version: ctx.connectionVersion,
    })?.secret;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
    storage.db.$client.close();
  };
  closers.push(close);
  return { app, storage, runtime, log, close };
}

export const send = (
  app: App,
  cookie: string,
  method: "GET" | "POST" | "DELETE",
  url: string,
  payload?: object,
) =>
  app.inject({
    method,
    url,
    headers: {
      ...LOCAL,
      cookie,
      ...(method === "GET" ? {} : { origin: "http://localhost:3000", [CSRF_HEADER]: "1" }),
    },
    ...(method === "GET" ? {} : { payload: payload ?? {} }),
  });

export async function backupNow(app: App, adminCookie: string): Promise<string> {
  const r = await send(app, adminCookie, "POST", "/api/admin/backups");
  expect(r.statusCode, r.body).toBe(201);
  return r.json<{ item: { id: string } }>().item.id;
}

/** One installation: data folder, key outside it, backups outside both. */
export function layout() {
  const root = tmp();
  return {
    root,
    dataDir: path.join(root, "data"),
    keyPath: path.join(root, "keys", "master.key"),
    backupDir: path.join(root, "backups"),
  };
}
