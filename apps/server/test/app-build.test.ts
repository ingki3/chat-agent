import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";

/** 새 버전 안내 (#262): the build of the served web app on every `/api` answer, nowhere without a built UI. */

const apps: { close: () => Promise<unknown> }[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

const ENTRY = "index-AbC_1-xY.js";
/** A built UI as Vite writes it: the entry module script in <head>, a preload and a stylesheet beside it. */
function builtWebDist(html?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-web-build-"));
  fs.mkdirSync(path.join(dir, "assets"));
  fs.writeFileSync(path.join(dir, "assets", ENTRY), "console.log(1)");
  fs.writeFileSync(
    path.join(dir, "index.html"),
    html ??
      `<!doctype html><html><head><title>Agent Lee</title>` +
        `<script type="module" crossorigin src="/assets/${ENTRY}"></script>` +
        `<link rel="modulepreload" crossorigin href="/assets/vendor-Zz9.js">` +
        `<link rel="stylesheet" crossorigin href="/assets/index-Qq1.css"></head><body><div id=root></div></body></html>`,
  );
  return dir;
}

async function app(webDist: string, env: Record<string, string> = {}) {
  const a = await buildApp(loadConfig({ NODE_ENV: "test", ...env }), {
    webDist,
    logger: false,
    db: createTestDb(),
  });
  apps.push(a);
  return a;
}

describe("X-App-Build (#262)", () => {
  it("names the served build on every /api answer: success, refusal, not found, a pre-routing error", async () => {
    const a = await app(builtWebDist());
    const cases: [string, number][] = [
      ["/api/health", 200],
      ["/api/auth/state", 200],
      ["/api/conversations", 401],
      ["/api/nope", 404],
      ["/api", 404],
      ["/api/x/%ZZ", 400], // frameworkErrors: no hook runs
    ];
    for (const [url, status] of cases) {
      const r = await a.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(status);
      expect(r.headers["x-app-build"], url).toBe(ENTRY);
    }
    // A state-changing call refused before its route (CSRF) carries it too.
    const post = await a.inject({ method: "POST", url: "/api/auth/logout", payload: {} });
    expect(post.statusCode).toBeGreaterThanOrEqual(400);
    expect(post.headers["x-app-build"]).toBe(ENTRY);
  });

  it("is not sent on the pages and files themselves (the page carries its build in its script)", async () => {
    const a = await app(builtWebDist());
    for (const url of ["/", "/c/123", `/assets/${ENTRY}`]) {
      const r = await a.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(200);
      expect(r.headers["x-app-build"], url).toBeUndefined();
    }
    // Not an /api path at all, even when it starts like one; a bad encoding outside /api neither.
    expect((await a.inject({ method: "GET", url: "/apiary" })).headers["x-app-build"]).toBeUndefined();
    expect((await a.inject({ method: "GET", url: "/c/%ZZ" })).headers["x-app-build"]).toBeUndefined();
  });

  it("is absent without a built UI, and when index.html has no entry script", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-web-none-"));
    const none = await app(empty);
    const r = await none.inject({ method: "GET", url: "/api/health" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["x-app-build"]).toBeUndefined();
    expect((await none.inject({ method: "GET", url: "/api/x/%ZZ" })).headers["x-app-build"]).toBeUndefined();

    const dev = await app(
      builtWebDist(
        '<!doctype html><title>Agent Lee</title><div id=root></div><script type="module" src="/src/main.tsx"></script>',
      ),
    );
    expect((await dev.inject({ method: "GET", url: "/api/health" })).headers["x-app-build"]).toBeUndefined();
  });

  it("is on an SSE stream's first answer too (hijacked: onSend does not run)", async () => {
    const a = await app(builtWebDist(), { DIAG_STREAM: "1" });
    await a.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(a.server.address() as AddressInfo).port}`;
    const ctl = new AbortController();
    const res = await fetch(`${base}/api/diag/stream?seconds=1`, { signal: ctl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("x-app-build")).toBe(ENTRY);
    ctl.abort();
    await res.body?.cancel().catch(() => {});
  });

  it("names no build on a stream without a built UI", async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-web-none-"));
    const a = await app(empty, { DIAG_STREAM: "1" });
    await a.listen({ host: "127.0.0.1", port: 0 });
    const base = `http://127.0.0.1:${(a.server.address() as AddressInfo).port}`;
    const ctl = new AbortController();
    const res = await fetch(`${base}/api/diag/stream?seconds=1`, { signal: ctl.signal });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-app-build")).toBeNull();
    ctl.abort();
    await res.body?.cancel().catch(() => {});
  });
});
