import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect } from "vitest";
import {
  CSRF_HEADER,
  type CitationNotePart,
  type MessagePart,
  type Run,
  type UploadedFile,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp, type BuildOptions } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createTestDb } from "../../src/db/client.js";
import { inProcessExtractor, ocrCapability } from "../../src/files/extract.js";
import { RuntimeRegistry } from "../../src/runtime/adapter.js";
import { FakeRuntime, type FakeScript, defaultScript } from "../../src/runtime/fake.js";
import { createFamily } from "./permission-matrix.js";

/**
 * An app that extracts uploads and answers with the file tools: what `file-tools.test.ts` and
 * `file-tools-hwp-cut.test.ts` share. They are two files because the values an app registers as secrets stay to the
 * end of a file and slow its later tests (#407). Everything in `closers` is closed after its test.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
export const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
export const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "file-tools-"));
  closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};
export const FIX = path.resolve(import.meta.dirname, "../../../../fixtures/extract");
export const LOCAL = { host: "localhost:3000" };
export const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

/**
 * The extractor of these tests: in this process (`inProcessExtractor` — the same worker, no sandbox), so what comes
 * after extraction (storage, scrubbing, the tools) is tested on every machine, the Linux CI included. Tests of the
 * sandboxed path pass `SANDBOX` (`file-tools.test.ts` — the app's own default) and run on macOS only.
 */
export const IN_PROCESS = inProcessExtractor(() =>
  ocrCapability(path.join(os.tmpdir(), "agentlee-test-ocr-lang")),
);

export async function start(runtimes: RuntimeRegistry, extra: Partial<BuildOptions> = {}) {
  const dataDir = path.join(tmp(), "data");
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: dataDir }), {
    db,
    ...(extra.extract ? {} : { extract: { runner: IN_PROCESS } }),
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    mcp: {
      skills: [SELFTEST_SKILL],
      egress: () =>
        ({
          endpoint: async () => ({ port: 9, url: "x", close: async () => {} }),
          close: async () => {},
        }) as never,
    },
    ...extra,
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const upload = async (cookie: string, conversationId: string, name: string, body?: Buffer) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/files`,
      headers: {
        ...WRITE,
        cookie,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload: body ?? fs.readFileSync(path.join(FIX, name)),
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json() as UploadedFile;
  };
  const get = (cookie: string | undefined, url: string) =>
    app.inject({ method: "GET", url, headers: { ...LOCAL, ...(cookie ? { cookie } : {}) } });
  /** Sends a message (with `fileIds` attached: a run reads the files of active messages only). */
  const send = async (
    cookie: string,
    conversationId: string,
    text: string,
    runtime?: string,
    fileIds?: string[],
  ) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/messages`,
      headers: { ...WRITE, cookie, "content-type": "application/json" },
      payload: { text, ...(runtime ? { runtime } : {}), ...(fileIds ? { fileIds } : {}) },
    });
    expect(res.statusCode, res.body).toBe(201);
    return waitRun(app, (res.json() as { run: Run }).run.id);
  };
  return { app, db, f, upload, get, send };
}

export async function waitRun(app: App, id: string) {
  for (let i = 0; i < 3000; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      const text = parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
      const results = parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
      return {
        run: r,
        parts,
        text,
        results,
        note: parts.find((p): p is CitationNotePart => p.type === "citation_note"),
      };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

export const fake = (script: FakeScript = defaultScript) => {
  const r = new RuntimeRegistry();
  r.register(new FakeRuntime({ script, runTools: true }));
  return r;
};

/** Tool results of a run as parsed JSON (what the MCP server answered). */
export const outputs = (r: Awaited<ReturnType<typeof waitRun>>) =>
  r.results.map((p) => (p as { output?: unknown }).output as Record<string, unknown>);

/** A script that calls the given tools (input may name `$FILE`), then answers. */
export function callsScript(
  calls: (id: string) => { call: string; input: Record<string, unknown> }[],
): FakeScript {
  return (input, memory) => {
    const m = /^\/calls (\S+)$/.exec(input.text);
    if (m) return [...calls(m[1]!), { text: "확인했어요." }];
    return defaultScript(input, memory);
  };
}
