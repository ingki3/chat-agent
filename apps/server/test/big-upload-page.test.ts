import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { BIG_EXPIRED_TEXT, files } from "../../web/src/api.js";
import { BIG_TIMING, BigUploads, type BigDeps } from "../../web/src/chat/big-upload.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The page's big uploads against the real server (#376 integration review 3): what the page says of an upload whose
 * answer was lost is what the server did with it — nothing here answers for the server. The page's `BigUploads` and
 * `api.ts` reach the app through `fetch`; both tell the time by one clock, and the page asks again every 5 s of it
 * while the line is down. Times are seconds since the server took the start and the first piece.
 */

const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  vi.unstubAllGlobals();
});

const PIECE = 4096;
const BYTES = 10_240; // three pieces; the first is 40% of it
const HOUR = 3600;
const RETRY = BIG_TIMING.retryMs / 1000;

/** An M4A as the content check sees one (`ftyp` at 4), every piece of other bytes. */
function m4a(): Buffer {
  const b = Buffer.from(Array.from({ length: BYTES }, (_, k) => (k * 7 + (k >> 8)) & 0xff));
  Buffer.from([0, 0, 0, 0x18]).copy(b, 0);
  Buffer.from("ftypM4A ").copy(b, 4);
  return b;
}

/** An answer lost, and the line down with it: the request's own time, whether it got to the server, and the return. */
type Loss = {
  what: "start" | "piece 2" | "piece 3" | "finish";
  at: number;
  arrived: boolean;
  back: number;
  /** Nothing is tried while the line is down (the computer sleeps). */
  asleep?: boolean;
};

async function page(losses: Loss[]) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-big-page-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: path.join(dir, "data"),
    MASTER_KEY_PATH: path.join(dir, "keys", "master.key"),
    ISOLATION_IN_PROCESS_FOR_TESTS: "1",
  });
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime());
  const t0 = Date.now();
  const clock = { t: t0 };
  const now = () => (clock.t - t0) / 1000;
  const app = await buildApp(config, {
    db: createTestDb(),
    runtimes,
    bigUploads: {
      limits: {
        pieceBytes: PIECE,
        smallBytes: 4096,
        bigBytes: 20_000,
        totalBytes: 200_000,
        freeMargin: 1000,
      },
      now: () => clock.t,
      freeBytes: () => Number.MAX_SAFE_INTEGER,
    },
  });
  await app.ready();
  closers.push(() => app.close());
  const f = await createFamily(app);
  const conv = app.conversations!.create(f.users.owner.id);

  const win = new EventTarget();
  /** What got to the server (or was lost right before it), and when: `piece 2 @32`. */
  const sent: string[] = [];
  const answers: number[] = [];
  let upAt = -Infinity;
  let tries = 0;
  const left = [...losses];
  const json = (status: number, body: string) =>
    new Response(body, { status, headers: { "content-type": "application/json" } });

  const toServer = async (url: string, init: RequestInit) => {
    const body = init.body instanceof Blob ? Buffer.from(await init.body.arrayBuffer()) : init.body;
    const r = await app.inject({
      method: init.method as "GET",
      url,
      headers: {
        ...(init.headers as Record<string, string>),
        host: "localhost:3000",
        origin: "http://localhost:3000",
        cookie: f.cookies.owner,
      },
      ...(body === undefined || body === null ? {} : { payload: body as Buffer | string }),
    });
    answers.push(r.statusCode);
    return json(r.statusCode, r.body);
  };

  vi.stubGlobal("window", { location: { reload: () => {} } });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const m = /\/(files|uploads|pieces|finish)(?:\/(\d+))?$/.exec(url);
    if (!m) return json(200, "{}"); // the look for the outer login after a failed request
    const what = { files: "list", uploads: "start", pieces: `piece ${m[2]}`, finish: "finish" }[m[1]!]!;
    if (now() < upAt) {
      // The line is down: nothing gets out, and the page tries again in 5 s — or as the line is back.
      tries++;
      clock.t = Math.min(clock.t + BIG_TIMING.retryMs, t0 + upAt * 1000);
      throw new TypeError("Failed to fetch");
    }
    if (left[0]?.what === what) {
      const loss = left.shift()!;
      clock.t = Math.max(clock.t, t0 + loss.at * 1000);
      sent.push(`${what} @${now()}`);
      if (loss.arrived) await toServer(url, init);
      upAt = loss.back;
      if (loss.asleep) clock.t = t0 + upAt * 1000;
      throw new TypeError("Failed to fetch");
    }
    if (what !== "list") sent.push(`${what} @${now()}`);
    return toServer(url, init);
  });

  const b = new BigUploads(f.users.owner.id, {
    api: files,
    window: win as unknown as BigDeps["window"],
    now: () => clock.t,
    // Its 5 s are the clock's (above), not the test's.
    timing: { ...BIG_TIMING, retryMs: 1 },
  });
  closers.push(() => b.close());
  const uploadId = crypto.randomUUID();
  const bytes = m4a();
  b.add({
    uploadId,
    file: new File([new Uint8Array(bytes)], "녹음.m4a", { type: "audio/mp4" }),
    conversation: async () => conv.id,
    fromNewChat: false,
  });
  const chip = () => b.list().find((e) => e.uploadId === uploadId);
  const over = () =>
    vi.waitFor(() => expect(chip()?.state).toMatch(/^(done|failed)$/), { timeout: 15_000, interval: 2 });
  const stored = () => app.files!.list(conv.id);
  /** The upload's end: the chip, and what the server has. */
  const end = async () => {
    await over();
    for (const row of stored()) {
      expect(fs.readFileSync(app.files!.pathOf(app.files!.get(row.id)!)).equals(bytes)).toBe(true);
    }
    return { chip: chip()!.state, words: chip()!.error, files: stored().length };
  };
  return { b, uploadId, chip, end, stored, sent, answers, now, tries: () => tries };
}

const DONE = { chip: "done", words: undefined, files: 1 };
const EXPIRED = { chip: "failed", words: BIG_EXPIRED_TEXT, files: 0 };

describe("a piece's answer lost: the server says whether the upload is over (#376 integration review 3)", () => {
  // Piece 2 taken at 32 s: the server keeps the upload until 3,632 s.
  it.each([
    [3599, DONE],
    [3601, DONE],
    [3615, DONE],
    [3632, DONE],
    [3633, EXPIRED],
    [5400, EXPIRED],
    [7200, EXPIRED],
  ])("the server took it at 32 s, the line back at %i s", async (back, want) => {
    const t = await page([{ what: "piece 2", at: 32, arrived: true, back }]);
    expect(await t.end()).toEqual(want);
    // Judged by the server: the same piece asked for again, once.
    expect(t.sent.slice(2, 4)).toEqual(["piece 2 @32", `piece 2 @${back}`]);
    expect(t.answers.at(-1)).toBe(want === DONE ? 201 : 410);
    expect(t.sent).toHaveLength(want === DONE ? 6 : 4);
  });

  it.each([
    [3601, DONE],
    [3633, EXPIRED],
  ])("the same, the computer asleep until %i s (no try in between)", async (back, want) => {
    const t = await page([{ what: "piece 2", at: 32, arrived: true, back, asleep: true }]);
    expect(await t.end()).toEqual(want);
    expect([t.tries(), t.sent[3]]).toEqual([0, `piece 2 @${back}`]);
  });

  // It never got there: the server counts from the first piece.
  it.each([
    [3599, DONE],
    [3600, DONE],
    [3601, EXPIRED],
  ])("the server never got it, the line back at %i s", async (back, want) => {
    const t = await page([{ what: "piece 2", at: 32, arrived: false, back }]);
    expect(await t.end()).toEqual(want);
    expect(t.sent[3]).toBe(`piece 2 @${back}`);
    expect(t.answers.at(-1)).toBe(want === DONE ? 201 : 410);
  });

  // Why two hours: a try just before the first hour is over may be the one the server took.
  it.each([
    [7190, DONE],
    [7196, EXPIRED],
  ])("taken only as it was sent again at 3,595 s, the line back at %i s", async (back, want) => {
    const t = await page([
      { what: "piece 2", at: 32, arrived: false, back: 3595 },
      { what: "piece 2", at: 3595, arrived: true, back },
    ]);
    expect(await t.end()).toEqual(want);
    expect(t.sent.slice(2, 5)).toEqual(["piece 2 @32", "piece 2 @3595", `piece 2 @${back}`]);
  });

  it.each([true, false])(
    "the line down for good (the server took it: %s): over once the server cannot have it any more",
    async (arrived) => {
      const t = await page([{ what: "piece 2", at: 32, arrived, back: Infinity }]);
      expect(await t.end()).toEqual(EXPIRED);
      expect(t.sent).toHaveLength(3);
      expect(t.now()).toBeGreaterThan(2 * HOUR);
      expect(t.now()).toBeLessThanOrEqual(2 * HOUR + RETRY);
    },
  );

  it.each(["✕", "account closed"])(
    "%s while it is not known, after the hour: nothing more sent",
    async (how) => {
      const t = await page([{ what: "piece 2", at: 32, arrived: true, back: Infinity }]);
      await vi.waitFor(() => expect(t.now()).toBeGreaterThan(HOUR + 60), { timeout: 4000, interval: 1 });
      if (how === "✕") t.b.cancel(t.uploadId);
      else t.b.close();
      const tries = t.tries();
      await new Promise((r) => setTimeout(r, 30));
      expect([t.b.list(), t.tries(), t.sent.length, t.stored()]).toEqual([[], tries, 3, []]);
    },
  );
});

describe("the start's and the finish's answer lost, against the server (#376 integration review 3)", () => {
  // Before the page knows the start was taken: no start sent again after its hour (integration review 2).
  it.each([
    [true, 3598, DONE, 2],
    [true, 3604, EXPIRED, 1],
    [false, 3598, DONE, 2],
    [false, 3604, EXPIRED, 1],
  ])("the start (the server took it: %s), the line back at %i s", async (arrived, back, want, starts) => {
    const t = await page([{ what: "start", at: 0, arrived, back }]);
    expect(await t.end()).toEqual(want);
    expect(t.sent.filter((s) => s.startsWith("start"))).toHaveLength(starts);
  });

  it.each([
    ["stored", true, 3599, DONE, 200],
    ["stored", true, 3601, DONE, 200],
    ["stored", true, 7100, DONE, 200],
    ["not stored", false, 3599, DONE, 201],
    ["not stored", false, 3601, EXPIRED, 410],
    ["not stored", false, 7100, EXPIRED, 410],
  ])("the finish, %s, the line back later (%s, %i s)", async (_n, arrived, back, want, last) => {
    const t = await page([{ what: "finish", at: 32, arrived, back }]);
    expect(await t.end()).toEqual(want);
    expect([t.answers.at(-1), t.sent.slice(-2)]).toEqual([last, ["finish @32", `finish @${back}`]]);
  });

  // A stored file has no time of its own: a computer that slept for a day still asks once.
  it.each([
    ["stored", true, DONE],
    ["not stored", false, EXPIRED],
  ])("the finish, %s, the computer asleep for a day: asked once more", async (_n, arrived, want) => {
    const t = await page([{ what: "finish", at: 32, arrived, back: 24 * HOUR, asleep: true }]);
    expect(await t.end()).toEqual(want);
    expect(t.sent.slice(-2)).toEqual(["finish @32", `finish @${24 * HOUR}`]);
  });
});
