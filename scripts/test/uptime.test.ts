import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { safeFetch } from "../../apps/server/src/isolation/net.js";
import {
  computeUptime,
  DEFAULT_LOCAL,
  formatReport,
  INTERVAL_MS,
  main,
  probeExternal,
  probeLocal,
  readRecords,
  readTokenFile,
  type CheckRecord,
  type ExternalRequest,
  type UptimeRecord,
} from "../uptime.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DAY = 24 * 3600_000;
const NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
const FROM = NOW - 7 * DAY;
const SLOTS = (7 * DAY) / INTERVAL_MS; // 2016

const ok = { ok: true, status: 200, ms: 40 };
const down = { ok: false, status: 0, ms: 10_000, error: "timeout" };
/** One check per slot over 7 days; `bad(i)` decides which slots fail and how. */
function week(bad: (i: number) => "app" | "tunnel" | "skip" | "none" | undefined = () => undefined) {
  const out: UptimeRecord[] = [];
  for (let i = 0; i < SLOTS; i++) {
    const kind = bad(i);
    if (kind === "skip") continue;
    const at = FROM + i * INTERVAL_MS + 1000;
    const rec: CheckRecord =
      kind === "app"
        ? { kind: "check", at, local: down, external: { ok: false, status: 502, ms: 50 } }
        : kind === "tunnel"
          ? { kind: "check", at, local: ok, external: down }
          : kind === "none"
            ? { kind: "check", at, local: ok, external: { skipped: true } }
            : { kind: "check", at, local: ok, external: ok };
    out.push(rec);
  }
  return out;
}

describe("uptime report", () => {
  it("passes at ≥ 99% over a full week and classifies failures", () => {
    // 15 failures out of 2016 = 99.26 %.
    const r = computeUptime(
      week((i) => (i < 10 ? "app" : i < 15 ? "tunnel" : undefined)),
      { now: NOW },
    );
    expect(r.slots).toBe(2016);
    expect(r.denominator).toBe(2016);
    expect(r.counts).toMatchObject({ ok: 2001, app: 10, tunnel: 5, missing: 0 });
    expect(r.verdict).toBe("pass");
    expect(formatReport(r)).toMatch(/합격/);
  });

  it("fails below 99%, and counts slots without any check as failures", () => {
    const r = computeUptime(
      week((i) => (i >= 100 && i < 130 ? "skip" : undefined)),
      { now: NOW },
    );
    expect(r.counts.missing).toBe(30);
    expect(r.recorded).toBe(2016 - 30);
    expect(r.verdict).toBe("fail");
    expect(r.uptime).toBeCloseTo(1986 / 2016, 6);
    expect(formatReport(r)).toMatch(/불합격/);
  });

  it("excludes planned stops from the denominator and shows them", () => {
    const records = week((i) => (i >= 200 && i < 260 ? "skip" : undefined));
    const a = FROM + 200 * INTERVAL_MS;
    const b = FROM + 260 * INTERVAL_MS;
    records.push({ kind: "planned_start", at: a, note: "filevault" }, { kind: "planned_end", at: b });
    const r = computeUptime(records, { now: NOW });
    expect(r.counts.planned).toBe(60);
    expect(r.counts.missing).toBe(0);
    expect(r.denominator).toBe(2016 - 60);
    expect(r.verdict).toBe("pass");
    // The same window given as a range.
    const r2 = computeUptime(
      [...week((i) => (i >= 200 && i < 260 ? "skip" : undefined)), { kind: "planned", from: a, to: b }],
      {
        now: NOW,
      },
    );
    expect(r2.counts.planned).toBe(60);
  });

  it("tolerates jitter and late starts, but counts real misses, outages and restarts correctly", () => {
    const at = (i: number, delay = 0): CheckRecord => ({
      kind: "check",
      at: FROM + i * INTERVAL_MS + 1000 + delay,
      local: ok,
      external: ok,
    });
    const series = (delay: (i: number) => number, skip: (i: number) => boolean = () => false) =>
      Array.from({ length: SLOTS }, (_, i) => i)
        .filter((i) => !skip(i))
        .map((i) => at(i, delay(i)));

    // ±1 s alternating (the review's case: was 50 %), and late starts up to 50 s.
    const jitter = computeUptime(
      series((i) => (i % 2 ? 1000 : -1000)),
      { now: NOW },
    );
    expect(jitter.counts).toMatchObject({ ok: 2016, missing: 0 });
    expect(jitter.verdict).toBe("pass");
    const late = computeUptime(
      series((i) => (i * 7919) % 50_000),
      { now: NOW },
    );
    expect(late.counts.missing).toBe(0);
    expect(late.slots).toBe(2016);

    // One check that never ran is one miss; a 1-hour outage (12 checks) is 12.
    expect(
      computeUptime(
        series(
          () => 0,
          (i) => i === 500,
        ),
        { now: NOW },
      ).counts.missing,
    ).toBe(1);
    const outage = computeUptime(
      series(
        () => 0,
        (i) => i >= 700 && i < 712,
      ),
      { now: NOW },
    );
    expect(outage.counts.missing).toBe(12);
    expect(outage.slots).toBe(2016);

    // A restart runs one extra check at load (20 s later): still one slot, and the worse result counts.
    const restart = series(() => 0);
    restart.push({ ...at(900), at: at(900).at + 20_000, local: down, external: down });
    const r = computeUptime(restart, { now: NOW });
    expect(r.slots).toBe(2016);
    expect(r.counts).toMatchObject({ ok: 2015, app: 1, missing: 0 });
    expect(r.recorded).toBe(2017);
  });

  it("follows the schedule shifted by restarts (the next check is an interval after the restart check)", () => {
    // 30 restarts over the week, each 120 s (or 200 s) after a regular check; launchd then runs every 5 minutes
    // from the restart check, so every later check is shifted.
    const records: CheckRecord[] = [];
    let t = FROM + 1000;
    let restarts = 0;
    while (t < NOW) {
      records.push({ kind: "check", at: t, local: ok, external: ok });
      const i = records.length;
      if (i % 67 === 0 && restarts < 30) {
        restarts++;
        t += restarts % 2 ? 120_000 : 200_000;
      } else t += INTERVAL_MS;
    }
    expect(restarts).toBe(30);
    const r = computeUptime(records, { now: NOW });
    expect(r.counts.missing).toBe(0);
    expect(r.counts.app + r.counts.tunnel).toBe(0);
    expect(r.verdict).toBe("pass");
    // The review's minimal case: 0 s → restart check at 120 s → next at 420 s is no miss.
    const base = FROM + 2 * DAY;
    const shifted: CheckRecord[] = [];
    for (let at = FROM + 1000; at <= base; at += INTERVAL_MS)
      shifted.push({ kind: "check", at, local: ok, external: ok });
    const restartAt = shifted.at(-1)!.at + 120_000;
    for (let at = restartAt; at < NOW; at += INTERVAL_MS)
      shifted.push({ kind: "check", at, local: ok, external: ok });
    const tiny = computeUptime(shifted, { now: NOW });
    expect(tiny.counts.missing).toBe(0);
  });

  it("refuses a verdict before 7 days are recorded or without the external path", () => {
    const partial = week().filter((r) => r.kind !== "check" || r.at > FROM + DAY);
    const r = computeUptime(partial, { now: NOW });
    expect(r.verdict).toBe("insufficient");
    expect(r.reasons.join()).toMatch(/7 days/);
    const noToken = computeUptime(
      week((i) => (i % 2 ? "none" : undefined)),
      { now: NOW },
    );
    expect(noToken.verdict).toBe("insufficient");
    expect(noToken.counts.unmeasured).toBe(1008);
    expect(computeUptime([], { now: NOW }).verdict).toBe("insufficient");
  });
});

const servers: http.Server[] = [];
afterEach(() => {
  while (servers.length) servers.pop()!.close();
});
async function serve(handler: http.RequestListener) {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}/api/health`;
}
const health = JSON.stringify({ status: "ok", service: "agent-lee", version: "0", uptimeSec: 1 });

/** An answer from the test's own server: `safeFetch` itself, its address and only then its options changed. */
const via =
  (url: string, seen: string[] = []): ExternalRequest =>
  (asked, o) => {
    seen.push(asked);
    return safeFetch(url, { ...o, allow: () => true });
  };
const HOST = "chat.app.invalid";
const SECRET = "svc-secret-NEVER-LOGGED-1234";
const TOKEN = { "CF-Access-Client-Id": "abc.access", "CF-Access-Client-Secret": SECRET };

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-uptime-")));
  dirs.push(d);
  return d;
}
/**
 * Runs a command in its own process group under a time limit; fails when it runs over or leaves a process behind. A
 * failure ends the group, checks that it is gone, and is reported as it was.
 */
async function runGroup(command: string, args: string[], opts: { cwd?: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(command, args, { ...opts, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const signal = (s: "SIGKILL" | 0) => {
    try {
      return process.kill(-child.pid!, s);
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EPERM";
    }
  };
  const gone = () => expect.poll(() => signal(0), { timeout: 5_000 }).toBe(false);
  let [stdout, stderr, late] = ["", "", false];
  child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
  const timer = setTimeout(() => {
    late = true;
    signal("SIGKILL");
  }, 20_000);
  try {
    const [status] = (await once(child, "close")) as [number | null];
    clearTimeout(timer);
    expect(late, `over the time limit: ${stderr}`).toBe(false);
    await gone();
    return { status, stdout, stderr };
  } catch (e) {
    clearTimeout(timer);
    signal("SIGKILL");
    await gone().catch(() => {
      throw new Error(`${String(e)} — and its process group is still there`, { cause: e });
    });
    throw e;
  }
}
/** A folder with a token file and, unless `env` is undefined, a `.env` of that text. */
function setup(env: string | undefined) {
  const dir = tmp();
  const tokenFile = path.join(dir, "uptime-token");
  fs.writeFileSync(tokenFile, `CF-Access-Client-Id: abc.access\nCF-Access-Client-Secret: ${SECRET}\n`, {
    mode: 0o600,
  });
  const envFile = path.join(dir, ".env");
  if (env !== undefined) fs.writeFileSync(envFile, env);
  return { dir, tokenFile, envFile, file: path.join(dir, "uptime.jsonl") };
}

describe("health probe", () => {
  it("succeeds only on our 200 health response within the timeout", async () => {
    expect(await probeLocal(await serve((_q, s) => s.end(health)))).toMatchObject({ ok: true, status: 200 });
    // An Access login page, a redirect, a 5xx and a hang are all failures.
    const page = await probeLocal(await serve((_q, s) => s.end("<html>login</html>")));
    expect(page).toMatchObject({ ok: false, status: 200, error: "not_health" });
    const redirect = await probeLocal(await serve((_q, s) => s.writeHead(302, { location: "/x" }).end()));
    expect(redirect).toMatchObject({ ok: false, status: 302 });
    expect(await probeLocal(await serve((_q, s) => s.writeHead(502).end()))).toMatchObject({
      ok: false,
      status: 502,
    });
    const hang = await probeLocal(await serve(() => {}), 100);
    expect(hang).toMatchObject({ ok: false, status: 0, error: "timeout" });
    const closed = await serve(() => {});
    servers.pop()!.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(await probeLocal(closed)).toMatchObject({ ok: false, status: 0, error: "refused" });
  });

  it("judges the external answer the same way", async () => {
    const ask = async (handler: http.RequestListener) =>
      probeExternal(HOST, TOKEN, { request: via(await serve(handler)) });
    expect(await ask((_q, s) => s.end(health))).toMatchObject({ ok: true, status: 200 });
    expect(await ask((_q, s) => s.end("<html>login</html>"))).toMatchObject({
      ok: false,
      status: 200,
      error: "not_health",
    });
    expect(await ask((_q, s) => s.writeHead(502).end())).toMatchObject({ ok: false, status: 502 });
    const closed = await serve(() => {});
    servers.pop()!.close();
    await new Promise((r) => setTimeout(r, 20));
    expect(await probeExternal(HOST, TOKEN, { request: via(closed) })).toMatchObject({
      ok: false,
      status: 0,
      error: "refused",
    });
  });

  it("never takes the service token to a redirect's address (#401 C6)", async () => {
    let next = 0;
    const other = await serve((_q, s) => (next++, s.end(health)));
    const first = await serve((_q, s) => s.writeHead(302, { location: other }).end());
    expect(await probeExternal(HOST, TOKEN, { request: via(first) })).toMatchObject({
      ok: false,
      status: 0,
      error: "redirect",
    });
    expect(next).toBe(0);
  });

  it("never connects to an internal address, whatever the public name resolves to (#401 C6, S5)", async () => {
    let asked = 0;
    const url = new URL(await serve((_q, s) => (asked++, s.end(health))));
    url.hostname = HOST;
    const r = await probeExternal(HOST, TOKEN, {
      request: (_url, o) => safeFetch(url.href, { ...o, resolve: async () => ["127.0.0.1"] }),
    });
    expect(r).toMatchObject({ ok: false, status: 0, error: "blocked" });
    expect(asked).toBe(0);
  });

  it("limits the whole external request, also when the answer keeps dripping (#401 C6)", async () => {
    const drip = await serve((_q, s) => {
      const t = setInterval(() => s.write(" "), 20);
      s.on("close", () => clearInterval(t));
    });
    const t0 = performance.now();
    const r = await probeExternal(HOST, TOKEN, { request: via(drip), timeoutMs: 300 });
    expect(r).toMatchObject({ ok: false, status: 0, error: "timeout" });
    expect(performance.now() - t0).toBeLessThan(5_000);
    for (const s of servers) s.closeAllConnections();
  });
});

/** Only characters a hostname may have, but no address: a label DNS cannot hold, or one the URL parser refuses. */
const BAD_NAMES: [string, string][] = [
  ["an empty label", "chat..app.invalid"],
  ["a leading hyphen", "-chat.app.invalid"],
  ["a single dot", "."],
  ["a 64-character label", `${"a".repeat(64)}.app.invalid`],
  ["a wrong international label", `${"a".repeat(63)}.xn--app-x.invalid`],
  ["a number as the last label", "chat.app.1"],
  ["numbers the parser reads as another address", "1.2.3"],
  ["a hexadecimal address", "0x7f.1"],
];

describe("uptime check (#401 C6)", () => {
  it("asks PUBLIC_HOST of .env, the token to it alone, and never writes the token down", async () => {
    const { tokenFile, envFile, file } = setup(`OTHER=1\nPUBLIC_HOST=${HOST}\n`);
    const tokens: Record<string, unknown> = {};
    const note = (who: string): http.RequestListener => {
      return (q, s) => {
        tokens[who] = q.headers["cf-access-client-secret"];
        s.end(health);
      };
    };
    const local = await serve(note("local"));
    const asked: string[] = [];
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const args = ["check", "--file", file, "--token-file", tokenFile, "--local", local];
    const request = via(await serve(note("external")), asked);
    vi.stubEnv("PUBLIC_HOST", "elsewhere.app.invalid"); // the shell's own: not used
    try {
      expect(await main(args, { envFile, request })).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(asked).toEqual([`https://${HOST}/api/health`]);
    expect(tokens).toEqual({ local: undefined, external: SECRET });
    expect(readRecords(file)).toMatchObject([{ local: { ok: true }, external: { ok: true } }]);
    // A failure (here: dripping past the limit) is written down the same way.
    const drip = await serve((_q, s) => {
      const t = setInterval(() => s.write(" "), 20);
      s.on("close", () => clearInterval(t));
    });
    expect(await main(args, { envFile, request: via(drip), timeoutMs: 300 })).toBe(0);
    expect(readRecords(file)[1]).toMatchObject({ external: { ok: false, status: 0, error: "timeout" } });
    expect(JSON.stringify(out.mock.calls) + fs.readFileSync(file, "utf8")).not.toMatch(
      new RegExp(`${SECRET}|${HOST}`),
    );
    for (const s of servers) s.closeAllConnections();
  });

  it.each([
    ["no .env", undefined, []],
    ["not set", "OTHER=1\n", []],
    ["empty", "PUBLIC_HOST=\n", []],
    ["an example", "PUBLIC_HOST=chat.example.com\n", []],
    ["a test domain", "PUBLIC_HOST=chat.app.test\n", []],
    ["not a hostname", `PUBLIC_HOST=https://${HOST}\n`, []],
    ...BAD_NAMES.map(([name, host]): [string, string, string[]] => [name, `PUBLIC_HOST=${host}\n`, []]),
    ...[
      `http://${HOST}/api/health`,
      "http://192.0.2.1:3000/api/health",
      `http://127.0.0.1@${HOST}/api/health`,
      `http://localhost.${HOST}/api/health`,
      "http://[2001:db8::1]:3000/api/health",
      "127.0.0.1:3000",
    ].map((url): [string, string, string[]] => [`--local ${url}`, `PUBLIC_HOST=${HOST}\n`, ["--local", url]]),
    ["--external given", `PUBLIC_HOST=${HOST}\n`, ["--external", `https://${HOST}/api/health`]],
    ["--external=… given", `PUBLIC_HOST=${HOST}\n`, [`--external=https://${HOST}/api/health`]],
  ])("stops before any request or record: %s", async (_case, env, extra) => {
    const { tokenFile, envFile, file } = setup(env);
    const local = await serve((_q, s) => s.end(health));
    const inner = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(health));
    const asked: string[] = [];
    vi.stubEnv("PUBLIC_HOST", HOST); // only in the shell: still not set
    const run = main(["check", "--file", file, "--token-file", tokenFile, "--local", local, ...extra], {
      envFile,
      request: via(local, asked),
    });
    await expect(run.finally(() => vi.unstubAllEnvs())).rejects.toThrow(
      new RegExp(`^${/^--[a-z]+/.exec(extra[0] ?? "") ?? "PUBLIC_HOST"}`),
    );
    expect([inner.mock.calls, asked, fs.existsSync(file)]).toEqual([[], [], false]);
  });

  it.each([
    [HOST, DEFAULT_LOCAL],
    [`${HOST}.`, "http://localhost:3000/api/health"],
    [`${"a".repeat(63)}.xn--bcher-kva.invalid`, "http://[::1]:3000/api/health"],
    ["localhost", "http://127.0.0.2:3000/api/health"],
  ])("still takes the address %s and the local one %s", async (host, local) => {
    const { tokenFile, envFile, file } = setup(`PUBLIC_HOST=${host}\n`);
    const inner = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(health));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const asked: string[] = [];
    // The real request takes the address too, and stops at the lookup's answer: nothing is connected.
    const request: ExternalRequest = (url, o) => {
      asked.push(url);
      return safeFetch(url, { ...o, resolve: async () => ["127.0.0.1"] });
    };
    const args = ["check", "--file", file, "--token-file", tokenFile];
    if (local !== DEFAULT_LOCAL) args.push("--local", local);
    expect(await main(args, { envFile, request })).toBe(0);
    expect([inner.mock.calls.map((c) => c[0]), asked]).toEqual([[local], [`https://${host}/api/health`]]);
    expect(readRecords(file)).toMatchObject([{ local: { ok: true }, external: { error: "blocked" } }]);
  });

  it("the token file: mode 600 only, none is fine", () => {
    const { dir, tokenFile } = setup(undefined);
    expect(readTokenFile(tokenFile)).toEqual(TOKEN);
    fs.chmodSync(tokenFile, 0o644);
    expect(() => readTokenFile(tokenFile)).toThrow(/mode 600/);
    expect(readTokenFile(path.join(dir, "missing"))).toBeUndefined();
  });

  /**
   * The daemon as installed once: its plist's own command, run as launchd does, against a release layout
   * (`current` → `releases/…`, `.env` → `shared/.env`). Nothing leaves this Mac: `localhost` is refused before a
   * connection, and `fetch` (the local check, 127.0.0.1:3000 in the plist) is replaced in the process.
   */
  it("a daemon installed once follows a new release and the setting of the moment, and exits 2 without one", async () => {
    const { dir: home, tokenFile } = setup(undefined);
    fs.mkdirSync(path.join(home, ".agentlee"), { mode: 0o700 });
    fs.renameSync(tokenFile, path.join(home, ".agentlee", "uptime-token"));
    const logs = path.join(home, "logs");
    fs.mkdirSync(path.join(home, "shared"));
    const env = (v: string) => fs.writeFileSync(path.join(home, "shared", ".env"), v, { mode: 0o600 });
    const release = (name: string) => {
      const dir = path.join(home, "releases", name);
      for (const f of [
        "package.json",
        "scripts/uptime.ts",
        "scripts/sse-probe.ts",
        "apps/server/package.json",
        "apps/server/src/public-host.ts",
        "apps/server/src/isolation/egress.ts",
        "apps/server/src/isolation/net.ts",
        "apps/server/src/observability/tunnel.ts",
      ]) {
        fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
        fs.copyFileSync(path.join(root, f), path.join(dir, f));
      }
      for (const d of ["node_modules", "apps/server/node_modules"])
        fs.symlinkSync(path.join(root, d), path.join(dir, d));
      fs.symlinkSync("../../shared/.env", path.join(dir, ".env"));
      fs.rmSync(path.join(home, "current"), { force: true });
      fs.symlinkSync(`releases/${name}`, path.join(home, "current"));
      return dir;
    };
    release("r1");

    const render = await runGroup(
      process.execPath,
      [path.join(root, "scripts/launchd-helper.mjs"), "render", "uptime"],
      {
        env: {
          AL_USER: "someone",
          AL_HOME: home,
          AL_NODE: process.execPath,
          AL_LOGDIR: logs,
          AL_APP: path.join(home, "current"),
        },
      },
    );
    expect(render.status, render.stderr).toBe(0);
    const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(render.stdout)![1]!;
    const [node, ...command] = [...args.matchAll(/<string>(.*?)<\/string>/g)].map((m) => m[1]!);
    const noFetch = path.join(home, "no-fetch.mjs");
    fs.writeFileSync(noFetch, `globalThis.fetch = async () => new Response("{}", { status: 503 });\n`);
    const run = (...extra: string[]) =>
      runGroup(node!, [...command, ...extra], {
        cwd: path.join(home, "current"),
        env: { HOME: home, PATH: "/usr/bin:/bin", NODE_OPTIONS: `--import=${noFetch}`, PUBLIC_HOST: HOST },
      });
    const records = () => readRecords(path.join(logs, "uptime.jsonl"));
    const blocked = { local: { status: 503 }, external: { ok: false, status: 0, error: "blocked" } };

    env("PUBLIC_HOST=localhost\n");
    const r1 = await run();
    expect(r1.status, r1.stderr).toBe(0);
    expect(records()).toMatchObject([blocked]);

    // A new release (its script says so) and the setting taken away: the same command sees both.
    const r2Dir = release("r2");
    const script = path.join(r2Dir, "scripts/uptime.ts");
    fs.writeFileSync(script, fs.readFileSync(script, "utf8").replace("`uptime: ", "`uptime r2: "));
    const r2 = await run();
    expect(r2.status, r2.stderr).toBe(0);
    expect(records()).toMatchObject([blocked, blocked]);
    env("PUBLIC_HOST=chat.example.com\n");
    const refused = await run();
    expect(refused.status).toBe(2);
    expect(refused.stderr).toMatch(/^uptime r2: PUBLIC_HOST /);
    for (const [name, host] of BAD_NAMES) {
      env(`PUBLIC_HOST=${host}\n`);
      const r = await run();
      expect([r.status, r.stderr], name).toEqual([2, refused.stderr]);
    }
    env("PUBLIC_HOST=localhost\n");
    const elsewhere = await run("--local", "http://192.0.2.1:3000/api/health");
    expect(elsewhere.status).toBe(2);
    expect(elsewhere.stderr).toMatch(/^uptime r2: --local/);
    expect(records()).toHaveLength(2);
    for (const r of [r1, r2, refused, elsewhere]) expect(r.stdout + r.stderr).not.toContain(SECRET);
  }, 180_000);
});
