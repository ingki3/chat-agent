import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, REPO_ROOT } from "../src/config.js";
import { isExampleDomain, readPublicHost } from "../src/public-host.js";
import { PRODUCTION_SETTINGS } from "./setup/production-settings.js";

/**
 * #401 C4: production needs a public address and an admin email of its own. Not set, empty or an example value: the
 * loader — what the server's start and the release install's check both call — refuses, naming the setting only.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-401-"));
  dirs.push(d);
  return d;
}

const production = (over: Record<string, string | undefined> = {}) =>
  loadConfig({ NODE_ENV: "production", ...PRODUCTION_SETTINGS, ...over });
/** The message `loadConfig` refuses with ("" when it does not). */
function refusal(over: Record<string, string | undefined>): string {
  try {
    production(over);
    return "";
  } catch (e) {
    return (e as Error).message;
  }
}

describe("settings production refuses to run without (#401 C4)", () => {
  it("takes both when they are set", () => {
    expect(production()).toMatchObject({
      env: "production",
      publicHost: PRODUCTION_SETTINGS.PUBLIC_HOST,
      adminEmail: PRODUCTION_SETTINGS.ADMIN_EMAIL,
    });
  });

  it.each([
    ["PUBLIC_HOST", "not set", undefined],
    ["PUBLIC_HOST", "empty", ""],
    ["PUBLIC_HOST", "an example", "chat.example.com"],
    ["ADMIN_EMAIL", "not set", undefined],
    ["ADMIN_EMAIL", "empty", ""],
    ["ADMIN_EMAIL", "an example", "admin@example.com"],
  ])("refuses %s %s, by name only", (name, _case, value) => {
    const message = refusal({ [name]: value });
    expect(message).toContain(name);
    const other = name === "PUBLIC_HOST" ? "ADMIN_EMAIL" : "PUBLIC_HOST";
    expect(message).not.toContain(other);
    for (const v of ["example.com", PRODUCTION_SETTINGS.PUBLIC_HOST, PRODUCTION_SETTINGS.ADMIN_EMAIL])
      expect(message).not.toContain(v);
  });

  it("names both at once, in Korean, and where to read on", () => {
    expect(refusal({ PUBLIC_HOST: undefined, ADMIN_EMAIL: undefined })).toBe(
      "설정 오류 — 운영 모드에는 실제 값이 필요해요. .env에서 고칠 설정: PUBLIC_HOST, ADMIN_EMAIL (없거나 예시 값이에요. docs/ops.md §43.4)",
    );
  });

  it("knows an example domain however it is written, and no other", () => {
    for (const d of ["example.com", "a.b.example.net", "example.org", "home.example", "chat.example.com."])
      expect(isExampleDomain(d), d).toBe(true);
    for (const d of ["myexample.com", "example.com.kr", "example.dev", "chat.app.test", "localhost"])
      expect(isExampleDomain(d), d).toBe(false);
    expect(refusal({ PUBLIC_HOST: "chat.example.org." })).toContain("PUBLIC_HOST");
    expect(refusal({ ADMIN_EMAIL: "Admin@Mail.EXAMPLE.com" })).toContain("ADMIN_EMAIL");
  });

  it("leaves the other modes as they were: the example values, no refusal", () => {
    for (const NODE_ENV of ["development", "test"])
      expect(loadConfig({ NODE_ENV })).toMatchObject({
        publicHost: "chat.example.com",
        adminEmail: "admin@example.com",
      });
  });

  it("takes every name it took before: the shape is the uptime check's business", () => {
    for (const PUBLIC_HOST of [
      "chat..app.test",
      "-chat.app.test",
      ".",
      `${"a".repeat(64)}.app.test`,
      "xn--app-x.test",
    ])
      expect(refusal({ PUBLIC_HOST }), PUBLIC_HOST).toBe("");
  });

  it("comes after the other refusals of production", () => {
    const bare = { PUBLIC_HOST: undefined, ADMIN_EMAIL: undefined };
    expect(refusal({ ...bare, FAKE_RUNTIME: "1" })).toContain("FAKE_RUNTIME");
    expect(refusal({ ...bare, ISOLATION_IN_PROCESS_FOR_TESTS: "1" })).toContain("ISOLATION_IN_PROCESS");
  });

  it("stops the server's own start before it opens anything", () => {
    const dir = tmp();
    const r = spawnSync(
      process.execPath,
      ["--conditions=development", "--import", "tsx", path.join(REPO_ROOT, "apps/server/src/index.ts")],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: "0",
          DATA_DIR: path.join(dir, "data"),
          MASTER_KEY_PATH: path.join(dir, "master.key"),
          BACKUP_DIR: path.join(dir, "backups"),
          PUBLIC_HOST: "chat.example.com",
          ADMIN_EMAIL: PRODUCTION_SETTINGS.ADMIN_EMAIL,
        },
        encoding: "utf8",
        timeout: 90_000,
      },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(".env에서 고칠 설정: PUBLIC_HOST (");
    expect(r.stdout + r.stderr).not.toMatch(/example\.com|app\.test/);
    expect(fs.readdirSync(dir)).toEqual([]);
  }, 120_000);
});

describe("PUBLIC_HOST for the uptime check (#401 C6)", () => {
  const read = (text: string | undefined) => {
    const file = path.join(tmp(), ".env");
    if (text !== undefined) fs.writeFileSync(file, text);
    return readPublicHost(file);
  };

  it("is read as the server's dotenv does", () => {
    expect(read('A=1\nexport PUBLIC_HOST = "chat.app.invalid" # comment\n')).toBe("chat.app.invalid");
  });

  it.each([
    ["no file", undefined],
    ["not set", "OTHER=chat.app.invalid\n# PUBLIC_HOST=chat.app.invalid\n"],
    ["empty", "PUBLIC_HOST=\n"],
    ["an example", "PUBLIC_HOST=chat.example.com\n"],
    ["a test domain", "PUBLIC_HOST=chat.app.test\n"],
    ["a test domain with a final dot", "PUBLIC_HOST=chat.app.test.\n"],
    ["an address with a scheme", "PUBLIC_HOST=https://chat.app.invalid\n"],
    ["an address with a port", "PUBLIC_HOST=chat.app.invalid:8443\n"],
    ["an address with a user name", "PUBLIC_HOST=a@chat.app.invalid\n"],
  ])("refuses %s, without the value", (_case, text) => {
    expect(() => read(text)).toThrow(/^PUBLIC_HOST 설정 오류/);
    expect(() => read(text)).not.toThrow(/invalid|example|app\.test/);
  });
});
