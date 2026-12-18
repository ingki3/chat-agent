import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CSRF_HEADER, FILE_LIMITS, type UploadedFile } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * Big uploads at their real sizes (#376 spec v2 C1·C10(b)): a 500 MB audio file in 8 MB pieces is stored whole, one
 * byte more is refused, the finish answers within 30 s; and while one comes in and is stored, the server answers
 * other requests within 1 s. Disk work of seconds to minutes: only with BIG_UPLOAD_SIZE=1 — the CI's own `big-upload`
 * shard (no retries, its own time limit, T5–T7) and the local measurement; each test's limit is 180 s (plan v2). The
 * rules themselves are tested at small sizes in big-upload.test.ts.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

/** A server of its own (a fresh data folder) with a conversation of a family owner. */
async function server() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-big-size-")));
  closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: path.join(root, "data"),
    MASTER_KEY_PATH: path.join(root, "keys", "master.key"),
    ISOLATION_IN_PROCESS_FOR_TESTS: "1",
  });
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime());
  const app = await buildApp(config, { db: createTestDb(), runtimes });
  await app.ready();
  closers.push(() => app.close());
  const f = await createFamily(app);
  const conv = app.conversations!.create(f.users.owner.id);
  return { app, cookie: f.cookies.owner, conv };
}
type Server = Awaited<ReturnType<typeof server>>;

const TOTAL = FILE_LIMITS.bigBytes;
const PIECE = FILE_LIMITS.pieceBytes;

/**
 * 500 MB sent in 8 MB pieces (an M4A as the content check sees one: `ftyp` at 4, then zeros) and finished: the
 * finish's answer, how long it took, and the SHA-256 of every byte sent.
 */
async function sendBig({ app, cookie, conv }: Server) {
  const uploadId = crypto.randomUUID();
  const s = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv.id}/uploads`,
    headers: { ...WRITE, cookie },
    payload: { uploadId, name: "녹음.m4a", bytes: TOTAL },
  });
  expect(s.statusCode, s.body).toBe(201);
  const { pieces } = s.json<{ pieces: number }>();
  expect(pieces).toBe(63);
  const zeros = Buffer.alloc(PIECE);
  const first = Buffer.alloc(PIECE);
  Buffer.from([0, 0, 0, 0x18]).copy(first, 0);
  Buffer.from("ftypM4A ").copy(first, 4);
  const whole = crypto.createHash("sha256");
  for (let seq = 1; seq <= pieces; seq++) {
    const size = seq < pieces ? PIECE : TOTAL - PIECE * (pieces - 1);
    const body = (seq === 1 ? first : zeros).subarray(0, size);
    whole.update(body);
    const r = await app.inject({
      method: "PUT",
      url: `/api/conversations/${conv.id}/uploads/${uploadId}/pieces/${seq}`,
      headers: {
        ...WRITE,
        cookie,
        "content-type": "application/octet-stream",
        "x-piece-sha256": crypto.createHash("sha256").update(body).digest("hex"),
      },
      payload: body,
    });
    expect(r.statusCode, r.body).toBe(200);
  }
  const t0 = performance.now();
  const done = await app.inject({
    method: "POST",
    url: `/api/conversations/${conv.id}/uploads/${uploadId}/finish`,
    headers: { ...WRITE, cookie },
  });
  return { done, finishMs: performance.now() - t0, sha: whole.digest("hex") };
}

describe.skipIf(process.env.BIG_UPLOAD_SIZE !== "1")("big uploads at their real sizes", () => {
  it(
    "500 MB in 8 MB pieces is stored whole; one byte more is refused; the finish answers within 30 s",
    { timeout: 180_000 },
    async () => {
      const srv = await server();
      const { app, cookie, conv } = srv;
      expect([TOTAL, PIECE]).toEqual([524_288_000, 8_388_608]);
      const over = await app.inject({
        method: "POST",
        url: `/api/conversations/${conv.id}/uploads`,
        headers: { ...WRITE, cookie },
        payload: { uploadId: crypto.randomUUID(), name: "녹음.m4a", bytes: TOTAL + 1 },
      });
      expect([over.statusCode, over.json()]).toEqual([413, { error: "file_too_large" }]);
      const { done, finishMs, sha } = await sendBig(srv);
      expect(done.statusCode, done.body).toBe(201);
      const row = app.files!.get(done.json<UploadedFile>().id)!;
      expect(row.bytes).toBe(TOTAL);
      expect(row.sha256).toBe(sha);
      expect(fs.statSync(app.files!.pathOf(row)).size).toBe(TOTAL);
      // Nothing of it left among the unfinished uploads.
      expect(fs.readdirSync(app.files!.paths.uploadsTmp).filter((n) => n.endsWith(".big"))).toEqual([]);
      // The measurement, for the PR's record.
      console.log(`big-upload-size: finish ${Math.round(finishMs)} ms`);
      expect(finishMs).toBeLessThan(30_000);
    },
  );

  it(
    "while 500 MB comes in and is stored, other requests (every 100 ms) are answered within 1 s",
    { timeout: 180_000 },
    async () => {
      const srv = await server();
      // Each probe has its time on a 100 ms grid from the first; its delay is measured from that time — so a stalled
      // event loop (the probe's timer firing late) counts as well as a slow answer (review 1). A probe whose time has
      // passed while the one before it was answered goes at once, from its own time.
      let slowest = 0;
      let asked = 0;
      let polling = true;
      const poll = (async () => {
        const first = performance.now();
        for (let k = 0; polling; k++) {
          const due = first + k * 100;
          const wait = due - performance.now();
          if (wait > 0) await new Promise((r) => setTimeout(r, wait));
          if (!polling) break;
          const h = await srv.app.inject({ method: "GET", url: "/api/health", headers: LOCAL });
          expect(h.statusCode).toBe(200);
          slowest = Math.max(slowest, performance.now() - due);
          asked++;
          // Times already past are skipped (one probe per 100 ms, never a burst after a stall).
          k = Math.max(k, Math.floor((performance.now() - first) / 100));
        }
      })();
      const { done } = await sendBig(srv);
      polling = false;
      await poll;
      expect(done.statusCode, done.body).toBe(201);
      console.log(
        `big-upload-size: slowest other request ${Math.round(slowest)} ms after its time, of ${asked}`,
      );
      expect(asked).toBeGreaterThan(0);
      expect(slowest).toBeLessThan(1000);
    },
  );
});
