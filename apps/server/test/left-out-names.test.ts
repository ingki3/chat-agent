import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CSRF_HEADER,
  FILE_LIMITS,
  type MessagePart,
  type PythonSkipReason,
  type Run,
  type ZipSkipped,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { maskedName } from "../src/files/store.js";
import type { PythonRunner } from "../src/python/runner.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime } from "../src/runtime/fake.js";
import { KNOWN_PLACEHOLDER, knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { holdsPart } from "./helpers/stored-name.js";

/**
 * The names of files left out (#473) — of a zip, and of what Python wrote — are masked by the rule of a stored file's
 * name (`maskedName`): a zip's entry by its whole name; a Python output by its whole path in the work folder, part by
 * part, shown whole or by its last part. Every expected name is written out; the values are synthetic.
 */

vi.setConfig({ testTimeout: 20_000 });
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const WRITE = { host: "localhost:3000", origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
const M = KNOWN_PLACEHOLDER;

function tmp(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agentlee-left-out-")));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An app whose `python_run` writes `written` (path → text), and what a runtime was told by our tools. */
async function start(written: readonly (readonly [string, string])[] = []) {
  const runner: PythonRunner = async (job) => {
    for (const [rel, text] of written) {
      const file = path.join(job.workdir, rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    return {
      ok: true,
      report: {
        status: "ok",
        exitCode: 0,
        errorType: null,
        traceback: null,
        stdout: "",
        stdoutChars: 0,
        stderr: "",
        stderrChars: 0,
      },
    };
  };
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ runTools: true }));
  const config = loadConfig({
    NODE_ENV: "test",
    DATA_DIR: path.join(tmp(), "data"),
    MASTER_KEY_PATH: path.join(tmp(), "master.key"),
    ISOLATION_IN_PROCESS_FOR_TESTS: "1",
  });
  const app = await buildApp(config, {
    db: createTestDb(),
    runtimes,
    runs: { flushMs: 0 },
    logStream: fs.createWriteStream("/dev/null"),
    python: {
      runner,
      state: () => ({
        state: "available",
        env: { runtime: { exe: "/opt/py/bin/python3.12", root: "/opt/py" } },
      }),
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const headers = { ...WRITE, cookie: f.cookies.owner };
  const conv = app.conversations!.create(f.users.owner.id).id;
  const post = (kind: "files" | "zips", name: string, payload: Buffer) =>
    app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/${kind}`,
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload,
    });
  /** A run that calls `python_run`: the names left out as the answer keeps them, and as the model was given them. */
  const python = async () => {
    const real = globalThis.fetch;
    const told: string[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (...a) => {
      const res = await real(...a);
      told.push(await res.clone().text());
      return res;
    });
    closers.push(() => spy.mockRestore());
    const r = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv}/messages`,
      headers: { ...headers, "content-type": "application/json" },
      payload: { text: "/python sum" },
    });
    expect(r.statusCode).toBe(201);
    const { id } = r.json<{ run: Run }>().run;
    await vi.waitFor(() => expect(app.runs!.get(id)!.endedAt).not.toBeNull(), { timeout: 10_000 });
    const parts = app.conversations!.messageById(app.runs!.get(id)!.assistantMessageId)!
      .parts as MessagePart[];
    const result = parts.find((p) => p.type === "tool_result")!;
    expect(told).toHaveLength(1);
    const text = (JSON.parse(told[0]!) as { result: { content: { text: string }[] } }).result.content[0]!
      .text;
    type Out = { files: unknown[]; skipped: { name: string; reason: PythonSkipReason }[] };
    return { kept: result.output as Out, told: JSON.parse(text) as Out, all: JSON.stringify(parts) + text };
  };
  return { post, python };
}

/** A zip of `names`, none of a kind the app takes. */
async function zipOf(names: readonly string[]): Promise<Buffer> {
  const z = new JSZip();
  for (const name of names) z.file(name, "x\n", { createFolders: false });
  return z.generateAsync({ type: "nodebuffer" });
}

const known = (values: readonly string[]) => {
  for (const v of values) {
    knownSecrets.add(v, { fresh: true });
    closers.push(() => knownSecrets.remove(v));
  }
};

/** A name without its extension; how Python's notice gives its path, its last part, and a zip's notice its name. */
type Case = { what: string; raw: string; path: string; last: string; zip: string };

const PLAIN = "synthetic-Qz7Lm2Vx9Rt4Kp8Wn3Hc6Jd";
const FOLDERS = "synthetic-Bf5Ty8Gs2/Nv4Xk9Pw7Zr3";
const CONTROL = "synthetic-Dh6Mc3Lq8\u0001Uj5Ea2Yt9Vb7";
const SHORT = "Rw4k/Tn8Fz2Hx6Sd9Gm3Cv7";
const VALUES = [PLAIN, FOLDERS, CONTROL, SHORT];
const MASKED: Case[] = [
  { what: "in the name", raw: `01-${PLAIN}`, path: `01-${M}`, last: `01-${M}`, zip: `01-${M}` },
  {
    what: "in a folder's name",
    raw: `02-${PLAIN}/그림`,
    path: `02-${M}/그림`,
    last: "그림",
    zip: "그림",
  },
  {
    what: "in a long name",
    raw: `03-${"a".repeat(180)}${PLAIN}`,
    path: `03-${"a".repeat(180)}${M}`,
    last: `03-${"a".repeat(180)}${M}`,
    zip: `03-${"a".repeat(180)}${M}`,
  },
  {
    what: "with a control character put in",
    raw: `04-${PLAIN.slice(0, 5)}\u0002${PLAIN.slice(5)}`,
    path: `04-${M}`,
    last: `04-${M}`,
    zip: `04-${M}`,
  },
  {
    what: "with a control character of its own",
    raw: `05-${CONTROL}`,
    path: `05-${M}`,
    last: `05-${M}`,
    zip: `05-${M}`,
  },
  {
    what: "across a folder's and a file's name",
    raw: `06-${FOLDERS}`,
    path: `06-${M}`,
    last: `06-${M}`,
    zip: `06-${M}`,
  },
  {
    what: "put together by the finished path",
    raw: `07-${SHORT.slice(0, 2)}\u0002${SHORT.slice(2)}`,
    path: `07-${M}`,
    last: `07-${M}`,
    // The last part of the name alone: the value's folder is not in it.
    zip: SHORT.slice(5),
  },
  {
    what: "its start only, at the end of the name",
    raw: `08-${PLAIN.slice(0, 12)}`,
    path: `08-${M}`,
    last: `08-${M}`,
    zip: `08-${M}`,
  },
];
/** Nothing the rule changes but its tidying. The first three come first in a folder's order. */
const PLAINS: Case[] = [
  { what: "a part with nothing left", raw: "\u0001/그림", path: "/그림", last: "그림", zip: "그림" },
  {
    what: "a folder path",
    raw: "10 자료/1분기/표.v2",
    path: "10 자료/1분기/표.v2",
    last: "표.v2",
    zip: "표.v2",
  },
  {
    what: "spaces and a dash",
    raw: "11 보고서 - 2026",
    path: "11 보고서 - 2026",
    last: "11 보고서 - 2026",
    zip: "11 보고서 - 2026",
  },
  {
    what: "a long name",
    raw: `12-${"b".repeat(230)}`,
    path: `12-${"b".repeat(193)}`,
    last: `12-${"b".repeat(193)}`,
    zip: `12-${"b".repeat(193)}`,
  },
  {
    what: "fewer characters of a value's start than the rule masks",
    raw: `13-${PLAIN.slice(0, 5)}`,
    path: `13-${PLAIN.slice(0, 5)}`,
    last: `13-${PLAIN.slice(0, 5)}`,
    zip: `13-${PLAIN.slice(0, 5)}`,
  },
];

describe.each([
  ["C1: a value", MASKED],
  ["C2: no value to mask", PLAINS],
] as const)("%s", (_c, cases) => {
  it("a zip's entries left out: named by the stored files' rule", async () => {
    known(VALUES);
    const t = await start();
    const r = await t.post("zips", "묶음.zip", await zipOf(cases.map((c) => `${c.raw}.bin`)));
    expect(r.statusCode).toBe(422);
    const { skipped } = r.json<{ skipped: ZipSkipped[] }>();
    for (const [k, c] of cases.entries()) {
      expect.soft(skipped[k], c.what).toEqual({ name: `${c.zip}.bin`, reason: "unsupported" });
      expect.soft(maskedName(`${c.raw}.bin`), `${c.what}: the rule itself`).toBe(`${c.zip}.bin`);
    }
    expect(skipped).toHaveLength(cases.length);
  });

  it.each([
    ["the whole path", "bin", "x\n", "unsupported_kind", "path"],
    ["the last part", "csv", "<html>\n", "not_text", "last"],
  ] as const)("Python's files left out, by %s: kept and told alike", async (_w, ext, text, reason, shown) => {
    known(VALUES);
    const t = await start(cases.map((c) => [`${c.raw}.${ext}`, text]));
    const { kept, told, all } = await t.python();
    expect(told).toEqual(kept);
    expect(kept.files).toEqual([]);
    for (const [k, c] of cases.entries())
      expect.soft(kept.skipped[k], c.what).toEqual({ name: `${c[shown]}.${ext}`, reason });
    expect(kept.skipped).toHaveLength(cases.length);
    for (const v of VALUES) expect(holdsPart(all, v), "a part of a value is kept or told").toBe(false);
  });
});

describe("names with nothing left, and a full conversation", () => {
  it("nothing left of the whole name: `file`", async () => {
    const zip = await (await start()).post("zips", "묶음.zip", await zipOf(["\u0002"]));
    expect(zip.json<{ skipped: ZipSkipped[] }>().skipped).toEqual([{ name: "file", reason: "unsupported" }]);
    const { kept } = await (await start([["\u0002", "x\n"]])).python();
    expect(kept.skipped).toEqual([{ name: "file", reason: "unsupported_kind" }]);
  });

  it("no place left: the first by its last part, the rest by their paths", async () => {
    known(VALUES);
    const t = await start([
      [`1-${FOLDERS}.csv`, "a\n"],
      [`2-${FOLDERS}.csv`, "a\n"],
      ["3 자료/표.csv", "a\n"],
    ]);
    for (let k = 0; k < FILE_LIMITS.perConversation; k++)
      expect((await t.post("files", `${k}.txt`, Buffer.from("메모\n"))).statusCode).toBe(201);
    const { kept, told } = await t.python();
    expect(told).toEqual(kept);
    expect(kept.skipped).toEqual(
      [`1-${M}.csv`, `2-${M}.csv`, "3 자료/표.csv"].map((name) => ({ name, reason: "conversation_full" })),
    );
  });
});
