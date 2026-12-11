import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { afterEach, describe, expect, it } from "vitest";
import { SKILL_SECRET_NAMES } from "@agentlee/mcp-tools/skills";
import { EXTERNAL_KEY_NAMES, loadConfig, REPO_ROOT } from "../src/config.js";
import { NO_EXTERNAL_KEYS } from "./setup/no-external-keys.js";

/**
 * #312 (principle S3): even with external keys in the shell, a test process — and every process a test starts — gets
 * none (vitest's globalSetup), and the e2e server refuses to start with one. Synthetic values only; names only in
 * every message.
 */

const SYNTHETIC = "synthetic-312-not-a-key";
/** The external keys `env` holds a value for, by name. */
const withValue = (env: Record<string, string | undefined>) =>
  EXTERNAL_KEY_NAMES.filter((name) => !!env[name]);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-312-"));
  dirs.push(d);
  return d;
}

/** The e2e run's own settings (playwright.config.ts), its folders in `dir`. */
const e2eRun = (dir: string) => ({
  NODE_ENV: "production",
  FAKE_RUNTIME: "1",
  FAKE_RUNTIME_IN_PRODUCTION: "e2e",
  DATA_DIR: path.join(dir, "data"),
  MASTER_KEY_PATH: path.join(dir, "master.key"),
  BACKUP_DIR: path.join(dir, "backups"),
});

/** A Node process started from this test, answering which external keys it holds. */
const LIST = `process.stdout.write(JSON.stringify(JSON.parse(process.argv[1]).filter((n) => !!process.env[n])))`;

describe("no external key reaches a test (#312)", () => {
  it("the list: the keys the config reads — runtime credentials and skill secrets — and the SDKs' own", () => {
    expect([...EXTERNAL_KEY_NAMES].sort()).toEqual(
      [
        ...SKILL_SECRET_NAMES,
        "CLAUDE_API_KEY",
        "CLAUDE_OAUTH_TOKEN",
        "CODEX_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
      ].sort(),
    );
    // Each one the config reads is taken from the environment by it.
    const all = loadConfig(Object.fromEntries(EXTERNAL_KEY_NAMES.map((name) => [name, SYNTHETIC])));
    expect(Object.keys(all.skillSecrets).sort()).toEqual([...SKILL_SECRET_NAMES].sort());
    expect(all.claude).toEqual({ apiKey: SYNTHETIC, oauthToken: SYNTHETIC });
    expect(all.codex).toEqual({ apiKey: SYNTHETIC });
    // Empty is "not configured".
    const none = loadConfig({ ...NO_EXTERNAL_KEYS });
    expect([none.skillSecrets, none.claude, none.codex]).toEqual([{}, undefined, undefined]);
  });

  it("this test process holds none of them", () => {
    expect(withValue(process.env)).toEqual([]);
  });

  it("nor does a process a test starts — with this environment spread (workers, isolation, audio, backup) or inherited", () => {
    for (const env of [{ env: { ...process.env } }, {}]) {
      const r = spawnSync(process.execPath, ["-e", LIST, JSON.stringify(EXTERNAL_KEY_NAMES)], {
        ...env,
        encoding: "utf8",
      });
      expect(r.status, r.stderr).toBe(0);
      expect(JSON.parse(r.stdout)).toEqual([]);
    }
  });

  it("a `.env` cannot fill them in: dotenv keeps a variable that is set, empty too", () => {
    const file = path.join(tmp(), ".env");
    fs.writeFileSync(file, EXTERNAL_KEY_NAMES.map((name) => `${name}=${SYNTHETIC}`).join("\n"));
    const env = { ...process.env };
    dotenv.config({ path: file, processEnv: env, quiet: true });
    expect(withValue(env)).toEqual([]);
    // Deleted instead, every one of them would be.
    const deleted = { ...process.env };
    for (const name of EXTERNAL_KEY_NAMES) delete deleted[name];
    dotenv.config({ path: file, processEnv: deleted, quiet: true });
    expect(withValue(deleted)).toEqual([...EXTERNAL_KEY_NAMES]);
  });

  it("the e2e run refuses to start with any of them — by name, never the value", () => {
    const run = e2eRun(tmp());
    let message = "";
    try {
      loadConfig({ ...run, OPENROUTER_API_KEY: SYNTHETIC, CODEX_API_KEY: SYNTHETIC });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(
      "Invalid configuration — the e2e run takes no external keys; set: CODEX_API_KEY, OPENROUTER_API_KEY",
    );
    for (const name of EXTERNAL_KEY_NAMES)
      expect(() => loadConfig({ ...run, [name]: SYNTHETIC }), name).toThrow(`set: ${name}`);
    // Empty: it starts. Not the e2e run: as before.
    expect(() => loadConfig({ ...run, ...NO_EXTERNAL_KEYS })).not.toThrow();
    expect(loadConfig({ OPENROUTER_API_KEY: SYNTHETIC }).skillSecrets.OPENROUTER_API_KEY).toBe(SYNTHETIC);
  });

  it("the e2e server's own start stops at that, before it opens anything (its data folder is never made)", () => {
    const dir = tmp();
    const r = spawnSync(
      process.execPath,
      ["--conditions=development", "--import", "tsx", path.join(REPO_ROOT, "apps/server/src/index.ts")],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...e2eRun(dir), PORT: "0", SERPER_API_KEY: SYNTHETIC },
        encoding: "utf8",
        timeout: 90_000,
      },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("the e2e run takes no external keys; set: SERPER_API_KEY");
    expect(r.stdout + r.stderr).not.toContain(SYNTHETIC);
    expect(fs.existsSync(path.join(dir, "data"))).toBe(false);
  }, 120_000);
});
