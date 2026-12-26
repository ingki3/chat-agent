import childProcess, { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { initStorage } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { PYTHON_LAUNCHER } from "../src/python/account.js";
import { WORKER_LAUNCHER } from "../src/workers/account.js";

/**
 * #518: the working folders an earlier process left, at the real server's start (its own file database). A folder
 * that is not there is nothing to say. When a folder (or the `.ctl` in it) cannot be listed or is not a plain folder,
 * that service's sweep is skipped and said once, in the warning it already has; the other sweeps still run.
 */
const ROOTS = [
  ["python", "scratch", "python.sweep_failed"],
  ["audio", "audio-scratch", "audio.sweep_failed"],
  ["youtube", "youtube-scratch", "youtube.sweep_failed"],
  ["worker", "worker-scratch", "worker.sweep_failed"],
] as const;
/** The two whose folder has a `.ctl` and may belong to an account of its own. */
const WITH_CTL = [
  [...ROOTS[0], PYTHON_LAUNCHER],
  [...ROOTS[3], WORKER_LAUNCHER],
] as const;
const KINDS = ["link", "file", "unreadable"] as const;

/** Every `sudo` the server would run, as [launcher, operation, job id]: counted, never run. */
const sudo: string[][] = [];
/** What the fake launcher does for a call (a test may set it). */
let launched: (call: string[]) => void = () => {};
const closers: (() => void)[] = [];
beforeEach(() => {
  const real = childProcess.spawnSync;
  const fake = ((command: string, args: string[], options: object) => {
    if (command !== "/usr/bin/sudo") return real(command, args, options);
    const call = args.slice(args.indexOf("--") + 1);
    sudo.push(call);
    launched(call);
    return { status: 0, stdout: "", stderr: "" };
  }) as typeof real;
  // The server's modules are loaded already (the setup file): their imports are switched, not mocked.
  vi.spyOn(childProcess, "spawnSync").mockImplementation(fake);
  syncBuiltinESMExports();
  if (!vi.isMockFunction(spawnSync)) throw new Error("the fake sudo is not in place");
});
afterEach(() => {
  launched = () => {};
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  while (closers.length) closers.pop()!();
});

/** A left-over job folder. */
function job(root: string): string {
  const dir = path.join(root, crypto.randomUUID());
  fs.mkdirSync(path.join(dir, "in"), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, "in", "f"), "synthetic");
  return dir;
}
const whole = (dir: string) => fs.readFileSync(path.join(dir, "in", "f"), "utf8") === "synthetic";
/** Which of them are there still — the entry itself, so a link to nothing counts. */
const left = (at: string[]) => at.filter((p) => fs.lstatSync(p, { throwIfNoEntry: false }));

/** Removing `stays` fails until the returned function is called. */
function refuse(stays: string): () => void {
  const rm = fs.rmSync;
  const spy = vi.spyOn(fs, "rmSync").mockImplementation((p, o) => {
    if (String(p).endsWith(path.basename(stays))) throw Object.assign(new Error("busy"), { code: "EBUSY" });
    rm(p, o);
  });
  return () => spy.mockRestore();
}

function scene() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-sweep-"));
  closers.push(() => fs.rmSync(base, { recursive: true, force: true }));
  const dataDir = path.join(base, "data");
  fs.mkdirSync(dataDir, { mode: 0o700 });

  /** One start of the server on this folder, until it is ready; then stopped. */
  const start = async (accounts = false) => {
    sudo.length = 0;
    const config = loadConfig({
      NODE_ENV: "test",
      DATA_DIR: dataDir,
      MASTER_KEY_PATH: path.join(base, "keys", "master.key"),
      ...(accounts ? { PYTHON_RUN_USER: "_synthetic_py", WORKER_RUN_USER: "_synthetic_wk" } : {}),
    });
    const storage = initStorage(config);
    const raw: string[] = [];
    const logStream = new Writable({ write: (c, _e, cb) => (raw.push(String(c)), cb()) });
    const app = await buildApp(config, { db: storage.db, masterKey: storage.masterKey, logStream });
    try {
      await app.ready();
      const status = (await app.inject({ url: "/api/health" })).statusCode;
      const said = raw
        .join("")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => String(l.msg).endsWith("sweep_failed"));
      return { status, said, log: raw.join("") };
    } finally {
      await app.close();
      storage.db.$client.close();
    }
  };

  /** Puts something else than a readable plain folder at `at`: what must stay as it is, and how to put it right. */
  const spoil = (at: string, kind: (typeof KINDS)[number]) => {
    if (kind === "unreadable") {
      const kept = job(at);
      fs.chmodSync(at, 0o300);
      const mend = () => fs.chmodSync(at, 0o700);
      closers.push(mend);
      return { kept, mend };
    }
    const elsewhere = path.join(base, "elsewhere");
    const kept = job(elsewhere);
    if (kind === "link") fs.symlinkSync(elsewhere, at);
    else fs.writeFileSync(at, "synthetic");
    return { kept, mend: () => fs.unlinkSync(at) };
  };

  /** A left-over in each of the other folders swept at the start. */
  const others = (dir: string) =>
    [...ROOTS.map((r) => r[1]), "zip-scratch"]
      .filter((d) => d !== dir)
      .map((d) => job(path.join(dataDir, d)));
  return { dataDir, start, spoil, others };
}

const notAsRoot = (kind: string) => kind === "unreadable" && process.getuid?.() === 0;
const FIELDS = ["hostname", "level", "msg", "pid", "time"];

describe("the sweeps at the server's start (#518)", () => {
  it("no folders: nothing said", async () => {
    const s = scene();
    const r = await s.start();
    expect(r.status).toBe(200);
    expect(r.said).toEqual([]);
  });

  for (const [name, dir, warning] of ROOTS) {
    for (const kind of KINDS)
      it.skipIf(notAsRoot(kind))(`${name}: its folder is ${kind} — skipped, said once`, async () => {
        const s = scene();
        const { kept, mend } = s.spoil(path.join(s.dataDir, dir), kind);
        const rest = s.others(dir);
        const r = await s.start();
        expect(r.status).toBe(200);
        expect(r.said.map((l) => l.msg)).toEqual([warning]);
        expect(Object.keys(r.said[0]!).sort()).toEqual(FIELDS);
        expect(r.log).not.toContain(path.basename(kept));
        expect(left(rest)).toEqual([]);
        // Put right: the next start sweeps the folder and has nothing to say.
        mend();
        expect(whole(kept)).toBe(true);
        const again = kind === "unreadable" ? kept : job(path.join(s.dataDir, dir));
        expect((await s.start()).said).toEqual([]);
        expect(left([again])).toEqual([]);
      });

    it(`${name}: one left-over cannot be removed — said once, the others gone`, async () => {
      const s = scene();
      const root = path.join(s.dataDir, dir);
      const [first, stays, last] = [job(root), job(root), job(root)];
      refuse(stays);
      const r = await s.start();
      expect(r.said.map((l) => l.msg)).toEqual([warning]);
      expect(left([first, stays, last])).toEqual([stays]);
    });

    it(`${name}: a left-over link to nothing — removed, nothing said`, async () => {
      const s = scene();
      const root = path.join(s.dataDir, dir);
      const all = [job(root), path.join(root, "link")];
      fs.symlinkSync(path.join(s.dataDir, "nowhere"), all[1]!);
      expect(left(all)).toEqual(all);
      expect((await s.start()).said).toEqual([]);
      expect(left(all)).toEqual([]);
    });

    it.skipIf(process.getuid?.() === 0)(
      `${name}: a left-over link to nothing cannot be removed — said once, removed once it can be`,
      async () => {
        const s = scene();
        const root = path.join(s.dataDir, dir);
        const link = path.join(root, "link");
        fs.mkdirSync(root, { mode: 0o700 });
        fs.symlinkSync(path.join(s.dataDir, "nowhere"), link);
        const rest = s.others(dir);
        // Listed, but nothing in it can be removed.
        fs.chmodSync(root, 0o500);
        closers.push(() => fs.chmodSync(root, 0o700));
        const r = await s.start();
        expect(r.status).toBe(200);
        expect(r.said.map((l) => l.msg)).toEqual([warning]);
        expect(left([link, ...rest])).toEqual([link]);
        fs.chmodSync(root, 0o700);
        expect((await s.start()).said).toEqual([]);
        expect(left([link])).toEqual([]);
      },
    );
  }

  for (const [name, dir, warning, launcher] of WITH_CTL) {
    /** The job ids this service's launcher was asked to clean. */
    const cleaned = () => sudo.filter((c) => c[0] === launcher && c[1] === "clean").map((c) => c[2]);

    for (const kind of KINDS)
      for (const account of [false, true])
        it.skipIf(notAsRoot(kind))(
          `${name}: its .ctl is ${kind}${account ? ", with an account" : ""} — skipped, said once`,
          async () => {
            const s = scene();
            const root = path.join(s.dataDir, dir);
            const jobs = [job(root), job(root)];
            const { kept, mend } = s.spoil(path.join(root, ".ctl"), kind);
            const rest = s.others(dir);
            const r = await s.start(account);
            expect(r.status).toBe(200);
            expect(r.said.map((l) => l.msg)).toEqual([warning]);
            expect(Object.keys(r.said[0]!).sort()).toEqual(FIELDS);
            expect(jobs.every(whole)).toBe(true);
            // The left-overs' sweep asks the launcher for nothing (a self-check after it may, on its own job).
            expect(cleaned()).toEqual([]);
            expect(left(rest)).toEqual([]);
            mend();
            expect(whole(kept)).toBe(true);
            expect((await s.start(account)).said).toEqual([]);
            expect(left(jobs)).toEqual([]);
            expect(cleaned().sort()).toEqual(account ? jobs.map((d) => path.basename(d)).sort() : []);
            if (kind === "unreadable") expect(fs.readdirSync(path.join(root, ".ctl"))).toEqual([]);
          },
        );

    it(`${name}: its folder is a link, with an account — no left-over is handed to the launcher`, async () => {
      const s = scene();
      const { kept } = s.spoil(path.join(s.dataDir, dir), "link");
      expect((await s.start(true)).said.map((l) => l.msg)).toEqual([warning]);
      expect(cleaned()).toEqual([]);
      expect(whole(kept)).toBe(true);
    });

    it(`${name}: the launcher removed the left-overs itself — nothing said`, async () => {
      const s = scene();
      const root = path.join(s.dataDir, dir);
      const jobs = [job(root), job(root)];
      launched = ([l, op, id]) => {
        if (l === launcher && op === "clean") fs.rmSync(path.join(root, id!), { recursive: true });
      };
      expect((await s.start(true)).said).toEqual([]);
      expect(cleaned().sort()).toEqual(jobs.map((d) => path.basename(d)).sort());
      expect(left(jobs)).toEqual([]);
    });

    const silent = name === "python";
    it(`${name}: a record in .ctl cannot be removed — ${silent ? "nothing said" : "said once"}, the rest gone`, async () => {
      const s = scene();
      const root = path.join(s.dataDir, dir);
      const ctl = path.join(root, ".ctl");
      const [first, stays, last] = [job(ctl), job(ctl), job(ctl)];
      const folder = job(root);
      const allow = refuse(stays);
      expect((await s.start()).said.map((l) => l.msg)).toEqual(silent ? [] : [warning]);
      expect(left([first, stays, last, folder])).toEqual([stays]);
      allow();
      expect((await s.start()).said).toEqual([]);
      expect(fs.readdirSync(ctl)).toEqual([]);
    });

    // The permissions of an install (docs/ops.md §35.2, §41.2): mode 070 and an inherited ACL on the folder.
    it.runIf(process.platform === "darwin")(
      `${name}: the installed ACL — swept, nothing said, the folder, its .ctl and the ACL kept`,
      async () => {
        const s = scene();
        const root = path.join(s.dataDir, dir);
        const ctl = path.join(root, ".ctl");
        fs.mkdirSync(root, { mode: 0o700 });
        const chmod = (...args: string[]) => execFileSync("/bin/chmod", args);
        chmod("+a", "group:everyone allow search", s.dataDir);
        chmod(
          "+a",
          "group:everyone allow list,add_file,add_subdirectory,delete_child,search,readattr,writeattr,file_inherit,directory_inherit",
          root,
        );
        const jobs = [job(root), job(ctl)];
        fs.chmodSync(root, 0o070);
        expect((await s.start()).said).toEqual([]);
        expect(left(jobs)).toEqual([]);
        expect(fs.readdirSync(root)).toEqual([".ctl"]);
        expect(fs.statSync(root).mode & 0o777).toBe(0o070);
        for (const d of [root, ctl])
          expect(execFileSync("/bin/ls", ["-lde", d], { encoding: "utf8" })).toContain("directory_inherit");
      },
    );
  }
});
