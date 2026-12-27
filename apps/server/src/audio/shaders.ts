import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { logEvent, type EventLogger } from "../logging.js";
import { isId } from "../observability/policy.js";
import { removeTree } from "../python/service.js";
import { realDataDir } from "../storage/data-lock.js";
import type { AudioEnv } from "./packages.js";

/** How long the server's stop waits for the steps it stopped to be gone (they are killed: milliseconds). */
const CLOSE_MS = 1000;

/**
 * Compiled GPU shaders for a meeting's speaker model steps (#291). macOS keeps them in the user's cache folder, which a
 * sandboxed step cannot reach, so every step compiled them all again (about 4 s). Here each step gets a folder **of its
 * own** in there (`agentlee-<data folder>-<uuid>`, `SandboxPolicy.shaders`): a copy of one base folder, removed once the
 * step's process has ended. The base is filled once per server start, behind the first speaker step, by a step that
 * hears only a synthetic tone — nothing a step with a person's sound writes is ever read by another one.
 *
 * Best effort: a step without a folder (the base not ready, a copy that failed) runs as before. Off — the base could not
 * be filled, a step with a folder failed by itself, the server stopping — it stays off until the next start.
 */
export class Shaders {
  private base: string | undefined;
  private filling: Promise<void> | undefined;
  private off = false;
  private readonly stop = new AbortController();
  /** The folders steps have now; `close` waits for them. */
  private readonly held = new Set<string>();
  private wake: () => void = () => undefined;
  private names: string | undefined;

  constructor(
    private readonly o: {
      dataDir: string;
      /** Runs the model on a synthetic tone with this folder; true when it answered. */
      fill: (env: AudioEnv, dir: string, signal: AbortSignal) => Promise<boolean>;
      /** The user's cache folder of the system (default: asked of macOS); undefined: none, off. */
      cacheDir?: (() => string | undefined) | undefined;
      log?: EventLogger | undefined;
    },
  ) {}

  /**
   * At the server's start, under the data folder's lock: what an earlier server of this data folder left. The cache
   * folder is every program's: only a real folder with a name `newName` gives goes; a file or a link is not ours.
   */
  sweep(): void {
    try {
      const root = this.root();
      for (const e of root ? fs.readdirSync(root, { withFileTypes: true }) : [])
        if (e.isDirectory() && this.isName(e.name)) removeTree(path.join(root!, e.name));
    } catch {
      // the next start
    }
  }

  /** A folder for one step — or none: not yet (the first call starts the fill), or not any more. `drop` it after. */
  take(env: AudioEnv): string | undefined {
    if (this.off) return undefined;
    if (!this.base) {
      this.filling ??= this.fill(env);
      return undefined;
    }
    let dir: string | undefined;
    try {
      dir = this.make(path.dirname(this.base));
      // On APFS a clone: milliseconds, no space of its own until the step writes.
      fs.cpSync(this.base, dir, { recursive: true, mode: fs.constants.COPYFILE_FICLONE });
      this.held.add(dir);
      return dir;
    } catch {
      if (dir) removeTree(dir);
      return undefined;
    }
  }

  /** The step's process has ended. A folder that cannot be removed is the next start's (`sweep`). */
  drop(dir: string): void {
    removeTree(dir);
    this.held.delete(dir);
    this.wake();
  }

  turnOff(): void {
    if (this.off) return;
    this.off = true;
    if (this.base) removeTree(this.base);
    this.base = undefined;
    if (!this.stop.signal.aborted) logEvent(this.o.log, "warn", "audio.shaders_off");
  }

  /** The server stops, the meetings' steps already told to: waits until their folders are gone — at most a second. */
  async close(): Promise<void> {
    this.stop.abort();
    this.turnOff();
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((r) => (timer = setTimeout(r, CLOSE_MS)));
    const gone = (async () => {
      await this.filling;
      while (this.held.size) await new Promise<void>((r) => (this.wake = r));
    })();
    await Promise.race([gone, late]);
    clearTimeout(timer);
  }

  private async fill(env: AudioEnv): Promise<void> {
    const started = Date.now();
    let dir: string | undefined;
    let ok = false;
    try {
      const root = this.root();
      if (root) {
        dir = this.make(root);
        ok = await this.o.fill(env, dir, this.stop.signal);
      }
    } catch {
      ok = false;
    }
    if (ok && !this.off) {
      this.base = dir;
      logEvent(this.o.log, "info", "audio.shaders_ready", { durationMs: Date.now() - started });
      return;
    }
    if (dir) removeTree(dir);
    this.turnOff();
  }

  private root(): string | undefined {
    return (this.o.cacheDir ?? darwinCacheDir)();
  }

  /**
   * The names of this data folder's: another server's on the same account are never touched. The folder is the one its
   * lock names (links and letter case resolved), asked once.
   */
  private prefix(): string {
    return (this.names ??= `agentlee-${crypto
      .createHash("sha256")
      .update(realDataDir(this.o.dataDir))
      .digest("hex")
      .slice(0, 12)}-`);
  }

  /** A new folder's name; `isName` knows these and no others (the server's own check of its ids). */
  private newName(): string {
    return this.prefix() + crypto.randomUUID();
  }

  private isName(name: string): boolean {
    const prefix = this.prefix();
    return name.startsWith(prefix) && isId(name.slice(prefix.length));
  }

  private make(root: string): string {
    const dir = path.join(root, this.newName());
    fs.mkdirSync(dir, { mode: 0o700 });
    try {
      return fs.realpathSync.native(dir);
    } catch (e) {
      removeTree(dir); // the caller never learns its name
      throw e;
    }
  }
}

function darwinCacheDir(): string | undefined {
  if (process.platform !== "darwin") return undefined;
  const r = spawnSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], {
    env: {},
    encoding: "utf8",
    timeout: 5000,
  });
  const dir = r.stdout?.trim();
  return r.status === 0 && dir && path.isAbsolute(dir) ? dir : undefined;
}
