import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";
import { afterEach, describe, expect, it } from "vitest";
import { SKILL_SECRET_NAMES } from "@agentlee/mcp-tools/skills";
import { loadConfig, REPO_ROOT } from "../src/config.js";
import { EXTERNAL_KEY_NAMES } from "../src/external-keys.js";
import { NoExternalKeys, TEST_ENV, assertNoExternalKeys, keysIn } from "./setup/no-external-keys.js";
import { PRODUCTION_SETTINGS } from "./setup/production-settings.js";

/**
 * #312 (principle S3): even with external keys in the shell, a test process — and every process a test starts — gets
 * none (vitest.config.ts empties them as it loads), dotenv is never let to refill them from a `.env`, and the e2e
 * server refuses to start with one. Synthetic values only; names only in every message.
 */

const SYNTHETIC = "synthetic-312-not-a-key";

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
  ...PRODUCTION_SETTINGS,
  FAKE_RUNTIME: "1",
  FAKE_RUNTIME_IN_PRODUCTION: "e2e",
  DATA_DIR: path.join(dir, "data"),
  MASTER_KEY_PATH: path.join(dir, "master.key"),
  BACKUP_DIR: path.join(dir, "backups"),
});

/**
 * Runs `script` in a Node process started from this test, and reads its answer — the external keys it holds — from
 * fd 3, a channel of its own: never from its stdout, where dotenv's own diagnostics (DOTENV_DEBUG) are written too.
 */
function childAnswer(
  script: string,
  args: string[],
  o: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string[] {
  const r = spawnSync(process.execPath, ["-e", script, ...args], {
    ...o,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(String(r.output[3])) as string[];
}
const ANSWER = `require("fs").writeSync(3, JSON.stringify(NAMES.filter((n) => !!process.env[n])))`;
/** Which external keys the process holds (argv: the names). */
const LIST = `const NAMES = JSON.parse(process.argv[1]); ${ANSWER}`;
/** The same after loading a `.env` the way the server's env.ts does — a path, nothing else (argv: the file, the names). */
const LOAD_THEN_LIST = `require("dotenv").config({ path: process.argv[1], quiet: true }); const NAMES = JSON.parse(process.argv[2]); ${ANSWER}`;

describe("no external key reaches a test (#312)", () => {
  it("the list (external-keys.ts) is what the config reads — runtime credentials, skill secrets — and the SDKs' own", () => {
    expect([...EXTERNAL_KEY_NAMES].sort()).toEqual(
      [
        ...SKILL_SECRET_NAMES,
        "CLAUDE_API_KEY",
        "CLAUDE_OAUTH_TOKEN",
        "CODEX_API_KEY",
        // The answer map's browser key (#362).
        "NCP_MAPS_CLIENT_ID",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
      ].sort(),
    );
    expect(new Set(EXTERNAL_KEY_NAMES).size).toBe(EXTERNAL_KEY_NAMES.length);
    // Each one the config reads is taken from the environment by it.
    const all = loadConfig(Object.fromEntries(EXTERNAL_KEY_NAMES.map((name) => [name, SYNTHETIC])));
    expect(Object.keys(all.skillSecrets).sort()).toEqual([...SKILL_SECRET_NAMES].sort());
    expect(all.claude).toEqual({ apiKey: SYNTHETIC, oauthToken: SYNTHETIC });
    expect(all.codex).toEqual({ apiKey: SYNTHETIC });
    expect(all.mapsClientId).toBe(SYNTHETIC);
    // Empty is "not configured".
    const none = loadConfig({ ...TEST_ENV });
    expect([none.skillSecrets, none.claude, none.codex, none.mapsClientId]).toEqual([
      {},
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("this test process holds none of them, and dotenv may not override a set variable in it", () => {
    expect(keysIn(process.env)).toEqual([]);
    expect(process.env.DOTENV_OVERRIDE).toBe("false");
  });

  it("nor does a process a test starts — with this environment spread (workers, isolation, audio, backup) or inherited", () => {
    for (const o of [{ env: { ...process.env } }, {}])
      expect(childAnswer(LIST, [JSON.stringify(EXTERNAL_KEY_NAMES)], o)).toEqual([]);
  });

  it("a `.env` cannot fill them in — here, or in a process loading it as the server and its CLIs do", () => {
    const file = path.join(tmp(), ".env");
    fs.writeFileSync(file, EXTERNAL_KEY_NAMES.map((name) => `${name}=${SYNTHETIC}`).join("\n"));
    const env = { ...process.env };
    dotenv.config({ path: file, processEnv: env, quiet: true });
    expect(keysIn(env)).toEqual([]);
    const child = (extra: Record<string, string>) =>
      childAnswer(LOAD_THEN_LIST, [file, JSON.stringify(EXTERNAL_KEY_NAMES)], {
        cwd: path.join(REPO_ROOT, "apps", "server"),
        env: { ...process.env, ...extra },
      });
    expect(child({})).toEqual([]);
    // dotenv's diagnostics on (they go to stdout): the same answer.
    expect(child({ DOTENV_DEBUG: "true" })).toEqual([]);
    // Why both settings matter: dotenv told to override (a shell's DOTENV_OVERRIDE=true), or the keys deleted
    // instead of emptied — every one of them would be filled in.
    expect(child({ DOTENV_OVERRIDE: "true" })).toEqual([...EXTERNAL_KEY_NAMES]);
    const deleted = { ...process.env };
    for (const name of EXTERNAL_KEY_NAMES) delete deleted[name];
    dotenv.config({ path: file, processEnv: deleted, quiet: true });
    expect(keysIn(deleted)).toEqual([...EXTERNAL_KEY_NAMES]);
  });

  it("the vitest runner is checked at its first step (a reporter's onInit): a key, or dotenv's override, fails the run", () => {
    expect(() => new NoExternalKeys().onInit()).not.toThrow();
    expect(() => assertNoExternalKeys({ ...TEST_ENV, OPENROUTER_API_KEY: SYNTHETIC }, "the runner")).toThrow(
      "external keys in the runner (#312): OPENROUTER_API_KEY",
    );
    expect(() => assertNoExternalKeys({ ...TEST_ENV, DOTENV_OVERRIDE: "true" }, "the runner")).toThrow(
      'DOTENV_OVERRIDE is not "false" in the runner (#312)',
    );
    let message = "";
    try {
      assertNoExternalKeys({ ...TEST_ENV, SERPER_API_KEY: SYNTHETIC }, "the runner");
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe("external keys in the runner (#312): SERPER_API_KEY"); // never the value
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
    expect(() => loadConfig({ ...run, ...TEST_ENV })).not.toThrow();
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
