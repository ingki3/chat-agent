import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GOOGLE_NEWS_SKILL, SEARCH_GOOGLE_SKILL } from "@agentlee/mcp-tools/skills";
import type { WorkerJob } from "../src/web/service.js";

/** The jobs handed to the real (sandboxed, networked) web worker: recorded, never run. */
const real = vi.hoisted(() => ({ jobs: [] as string[], skills: [] as string[] }));
vi.mock("../src/web/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/web/service.js")>()),
  sandboxedWorker: () => async (job: WorkerJob) => {
    real.jobs.push(job.op);
    return { ok: false, code: "web_unreachable" };
  },
}));
const { buildApp } = await import("../src/app.js");
const { loadConfig } = await import("../src/config.js");
const { FIXTURE_PAGES, FIXTURE_SEARCH } = await import("../src/runtime/fake-citations.js");
const { createTestDb } = await import("../src/db/client.js");
const { createFamily } = await import("./helpers/permission-matrix.js");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fake-web-"));
const closers: (() => unknown)[] = [];
afterAll(async () => {
  for (const c of closers) await c();
  fs.rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => void ((real.jobs.length = 0), (real.skills.length = 0)));

describe("the scripted runtime's server asks no real web page or search (#315)", () => {
  it("registered pages and searches answer; any other fails before the real worker or a search skill", async () => {
    const app = await buildApp(
      loadConfig({
        NODE_ENV: "test",
        FAKE_RUNTIME: "1",
        DATA_DIR: path.join(dir, "data"),
        MASTER_KEY_PATH: path.join(dir, "k"),
      }),
      {
        db: createTestDb(),
        logger: false,
        mcp: {
          // Installed as on a developer's Mac, the key set: neither is asked.
          skills: [GOOGLE_NEWS_SKILL, SEARCH_GOOGLE_SKILL].map((s) => ({
            ...s,
            dir: "/nonexistent",
            entry: "/nonexistent/x.py",
          })),
          secrets: { SERPER_API_KEY: "synthetic-serper-key-315-000000" },
          python: { exe: "/opt/py/bin/python3.12", root: "/opt/py" },
          egress: () => ({
            endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
            close: async () => {},
          }),
          runSkill: async (s) => (real.skills.push(s.name), { ok: true, output: { results: [] } }),
        },
      },
    );
    closers.push(() => app.close());
    const f = await createFamily(app);
    const c = app.conversations!.create(f.users.owner.id);
    const scope = { userId: f.users.owner.id, conversationId: c.id, runId: "r" };
    const web = app.mcp!.web!;
    const page = FIXTURE_PAGES[0]!.url;
    expect(await web.fetch({ url: page }, scope)).toMatchObject({ ok: true, output: { url: page } });
    const [query, hits] = Object.entries(FIXTURE_SEARCH)[0]!;
    expect(await web.search({ query }, scope)).toMatchObject({
      ok: true,
      output: { results: hits.map(({ url }) => ({ url })) },
    });
    expect(await web.fetch({ url: "https://unregistered.invalid/a" }, scope)).toMatchObject({ ok: false });
    for (const query of ["등록하지 않은 검색어", "constructor", "toString"])
      expect(await web.search({ query }, scope), query).toMatchObject({ ok: false });
    expect(await web.fetchImage("https://unregistered.invalid/a.png", () => true)).toMatchObject({
      ok: false,
    });
    expect(real).toEqual({ jobs: [], skills: [] });
  });
});
