import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CSRF_HEADER, type MessagePart, type Run } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb, type Db } from "../src/db/client.js";
import { dreamingRequest } from "../src/dreaming/prompt.js";
import { maskTranslationTexts } from "../src/meetings/translate.js";
import { notesBlock } from "../src/research/prompts.js";
import { ResearchStore } from "../src/research/store.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, type FakeStep } from "../src/runtime/fake.js";
import { McpTokens } from "../src/isolation/tokens.js";
import { McpService } from "../src/mcp/service.js";
import type { StartContext } from "../src/runtime/adapter.js";
import { CODEX_MODELS, CodexAdapter } from "../src/runtime/codex.js";
import { FINAL_JSON_COLUMNS, TEXT_COLUMNS } from "../src/secrets/columns.js";
import { registerResponseScrub } from "../src/secrets/http.js";
import {
  KNOWN_PLACEHOLDER,
  KnownSecrets,
  knownMasks,
  knownSecrets,
  PartsScrubCache,
  scrubKnown,
  scrubKnownAscii,
} from "../src/secrets/known.js";
import {
  finalParts,
  maskSerialized,
  scrubArrayForJson,
  scrubForJson,
  SECRET_BLOCKED,
  SecretBlocked,
  textHolds,
} from "../src/secrets/serialized.js";
import { sseFrame } from "../src/sse.js";
import { cx, newLog, replaySpawn } from "./helpers/codex-replay.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * #297: known secrets out of the final serialized string — what is really stored or sent — not only each value before
 * it is serialized. JSON's escaping can spell a registered value no value holds; a mask can complete another registered
 * value. Synthetic values only; FakeRuntime, a fake push sender, no outside service.
 */

/** [name, registered value, raw text that holds it only once JSON-escaped]. */
const FORMS: [string, string, string][] = [
  ["doubled backslash", "SYN297aa\\\\", "SYN297aa\\"],
  ["backslash and quote", 'SYN297bb\\"', 'SYN297bb"'],
  ["control escape", "SYN297cc\\n", "SYN297cc\n"],
  ["unicode escape", "SYN297dd\\u0001", "SYN297dd\u0001"],
  ["lone surrogate", "SYN297ee\\ud800", "SYN297ee\ud800"],
];
const VALUES = FORMS.map(([, v]) => v);
/** Each raw form inside ordinary words (never at a text's end: the cut-off rule is not what is tested). */
const RAWS = FORMS.map(([, , raw]) => `앞말 ${raw} 뒷말`).join(" / ");
/** ㉯: A masked makes B (B holds the mask). */
const A = "SYN297ffAB";
const B = "Kc[숨김]Rd";
const CHAIN = `앞말 Kc${A}Rd 뒷말`;

/** Only JSON's structure holds its start: no field can be masked to take it out. */
const ACROSS = '","b":"omega297';

const registered: string[] = [];
const register = (...vs: string[]) => {
  for (const v of vs) {
    registered.push(v);
    knownSecrets.add(v);
  }
};
type App = Awaited<ReturnType<typeof buildApp>>;
const apps: App[] = [];
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  while (apps.length) await apps.pop()!.close();
  while (registered.length) knownSecrets.remove(registered.pop());
});

/** Whether a string as it is stored or sent holds a registered value (complete values, every occurrence). */
const holds = (s: string, registry: KnownSecrets = knownSecrets) =>
  knownMasks(s, { all: true, tail: false, registry }).length > 0;

describe("the precondition: the raw text holds none of them, its JSON text all of them", () => {
  it("each form is found only once escaped", () => {
    const reg = new KnownSecrets();
    for (const [name, value, raw] of FORMS) {
      reg.add(value);
      expect(holds(`앞말 ${raw} 뒷말`, reg), name).toBe(false);
      expect(JSON.stringify(raw)).toContain(value);
      expect(holds(JSON.stringify(`앞말 ${raw} 뒷말`), reg), name).toBe(true);
    }
  });
});

describe("scrubForJson — the common check (C1, C6, C8)", () => {
  it("each form masked in the JSON text; nothing registered — the same object", () => {
    const value = { text: RAWS, nested: [{ t: RAWS }], n: 3 };
    expect(scrubForJson(value).ok && scrubForJson(value)).toMatchObject({ value }); // identity before registering
    const before = scrubForJson(value);
    expect(before.ok && before.value).toBe(value);
    register(...VALUES);
    const r = scrubForJson(value);
    expect(r.ok).toBe(true);
    const json = JSON.stringify(r.ok && r.value);
    for (const v of VALUES) expect(json).not.toContain(v);
    expect(holds(json)).toBe(false);
    // Only the words around each form are masked; the rest stays.
    expect(json).toContain("앞말");
    expect(json).toContain(KNOWN_PLACEHOLDER);
  });

  it("keys are never rewritten: a value only a key's JSON form holds is refused", () => {
    register(FORMS[1]![1]);
    expect(scrubForJson({ [`k ${FORMS[1]![2]} k`]: 1 }).ok).toBe(false);
  });

  it("a match wholly inside a number token is a server number's chance match — not refused (numbers masked by value elsewhere)", () => {
    register("12345678");
    const v = { at: 1765612345678, text: "ok" };
    const r = scrubForJson(v);
    expect(r.ok && r.value).toBe(v);
  });

  it("across two fields (JSON syntax between them): refused; an array's touched items replaced and checked again", () => {
    // Begins in the structure (no field ends with 8 of its characters — the cut-off rule would mask that field).
    register(ACROSS);
    expect(scrubForJson({ a: "alpha", b: "omega297" }).ok).toBe(false);
    // One whose first characters end a field: that field is masked (the cut-off rule on its JSON form).
    expect(scrubForJson({ a: "x", b: "alpha297" }).ok).toBe(true);
    knownSecrets.remove(ACROSS);
    registered.pop();
    register('alpha297"},{"text":"omega');
    const items = [{ text: "alpha297" }, { text: "omega" }, { text: "keep" }];
    const r = scrubArrayForJson(items, (x) => ({ ...x, text: KNOWN_PLACEHOLDER }));
    expect(r.ok).toBe(true);
    const json = JSON.stringify(r.ok && r.value);
    expect(holds(json)).toBe(false);
    expect(json).toContain("keep");
  });

  it("a changed value the column's schema refuses is not written (D3·D4)", () => {
    register(FORMS[0]![1]);
    const r = scrubForJson(
      { kind: FORMS[0]![2] },
      {
        parse: (v) => {
          if ((v as { kind: string }).kind !== FORMS[0]![2]) throw new Error("schema");
          return v as { kind: string };
        },
      },
    );
    expect(r.ok).toBe(false);
  });
});

describe("㉯ — a mask that makes another value is masked again (C4)", () => {
  it("scrubKnown, scrubKnownAscii (stays ASCII), maskSerialized and the translations' masking", () => {
    register(A, B);
    const once = scrubKnown(CHAIN);
    expect(once).not.toContain(B);
    expect(holds(once)).toBe(false);
    const ascii = scrubKnownAscii(`https://x.test/?q=Kc${A}Rd`);
    expect(ascii).toMatch(/^[\x20-\x7e]*$/);
    expect(holds(decodeURIComponent(ascii))).toBe(false);
    expect(holds(maskSerialized(CHAIN))).toBe(false);
    const tr = maskTranslationTexts(["앞 Kc", `${A}Rd 뒤`], knownSecrets);
    expect(holds(tr.join(""))).toBe(false);
  });
});

describe("the parts' final check from where they grew (#155) — the same answer as a whole check (C8)", () => {
  it("random growth: every save, the masks a full scan finds", () => {
    const pool = [
      "평범한 글 ",
      "ordinary ",
      "\\n",
      "%",
      "\n",
      '"',
      "}",
      "]",
      ...FORMS.map(([, , raw]) => raw),
      "SYN297cc",
    ];
    for (let seed = 1; seed <= 40; seed++) {
      let a = seed;
      const r = (n: number) => ((a = (a * 1103515245 + 12345) & 0x7fffffff), a % n);
      const reg = new KnownSecrets();
      for (const v of VALUES) reg.add(v);
      const cache = new PartsScrubCache();
      const parts: MessagePart[] = [];
      for (let step = 0; step < 50; step++) {
        const op = r(6);
        const last = parts.at(-1);
        if (op < 3 && last?.type === "text") last.text += pool[r(pool.length)]!;
        else if (op < 4) parts.push({ type: "text", text: pool[r(pool.length)]! });
        else
          parts.push({ type: "tool_result", callId: `c${step}`, output: { snippet: pool[r(pool.length)]! } });
        const json = JSON.stringify(parts);
        const got = cache.grownMasks("parts", json, reg, false);
        expect(got, `seed ${seed} step ${step}`).toEqual(knownMasks(json, { tail: false, registry: reg }));
      }
    }
  });
});

async function runApp(steps: () => FakeStep[]) {
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ script: steps }));
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
  });
  apps.push(app);
  const f = await createFamily(app);
  const headers = {
    host: "localhost:3000",
    cookie: f.cookies.owner,
    origin: "http://localhost:3000",
    [CSRF_HEADER]: "1",
    "content-type": "application/json",
  };
  const send = async (text: string) => {
    const conv = app.conversations!.create(f.users.owner.id);
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/messages`,
      headers,
      payload: { text },
    });
    expect(res.statusCode).toBe(201);
    return { run: res.json<{ run: Run }>().run, conv };
  };
  const waitRun = async (id: string) => {
    for (let i = 0; i < 3000; i++) {
      const r = app.runs!.get(id);
      if (r?.endedAt) return r;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("run did not finish");
  };
  return { app, db, f, headers, send, waitRun };
}

describe("stores and sends of a chat run (C1, C2, C4)", () => {
  it("parts, search text, run events, the run's SSE and the messages answer hold no form and no chain value", async () => {
    register(...VALUES, A, B);
    const { app, db, headers, send, waitRun } = await runApp(() => [
      { text: `${RAWS} ` },
      {
        tool: "sources_list",
        ms: 0,
        input: { q: RAWS },
        output: { items: [{ snippet: RAWS, title: CHAIN }] },
      },
      { text: `${CHAIN} 끝.` },
    ]);
    const { run, conv } = await send("go");
    expect((await waitRun(run.id)).status).toBe("done");
    const row = db.$client
      .prepare("select parts, search_text as s from messages where id = ?")
      .get(run.assistantMessageId) as { parts: string; s: string };
    expect(holds(row.parts)).toBe(false);
    expect(holds(row.s)).toBe(false);
    expect(row.parts).toContain("뒷말");
    const events = db.$client.prepare("select data from run_events where run_id = ?").all(run.id) as {
      data: string;
    }[];
    expect(events.length).toBeGreaterThan(0);
    for (const e of events) expect(holds(e.data)).toBe(false);
    const sse = await app.inject({ method: "GET", url: `/api/runs/${run.id}/events`, headers });
    expect(sse.body).toContain("event:");
    expect(holds(sse.body)).toBe(false);
    const msgs = await app.inject({ method: "GET", url: `/api/conversations/${conv.id}/messages`, headers });
    expect(msgs.statusCode).toBe(200);
    expect(holds(msgs.body)).toBe(false);
  });
});

describe("hand-serialized JSON columns (C1, C6)", () => {
  it("research plan and state: masked as stored; the first state checked too", async () => {
    register(...VALUES);
    const { app, db, f } = await runApp(() => []);
    const conv = app.conversations!.create(f.users.owner.id);
    const msg = app.conversations!.append(conv.id, { role: "assistant", parts: [] });
    const store = new ResearchStore(db);
    const job = store.create({
      conversationId: conv.id,
      ownerId: f.users.owner.id,
      messageId: msg.id,
      question: "질문",
      fileIds: [],
      backend: "claude-code",
    });
    store.update(job.id, {
      plan: { questions: [{ text: RAWS }] } as never,
      state: { stage: "plan", round: 0, reflected: -1, questions: [RAWS], timedOut: false } as never,
    });
    const row = db.$client.prepare("select plan, state from research_jobs where id = ?").get(job.id) as {
      plan: string;
      state: string;
    };
    expect(holds(row.plan)).toBe(false);
    expect(holds(row.state)).toBe(false);
  });
});

describe("the HTTP response hook and SSE frames (C2, C6)", () => {
  async function hookApp(body: unknown, type = "application/json") {
    const app = Fastify();
    registerResponseScrub(app);
    app.get("/x", async (_req, reply) => reply.type(type).send(body));
    await app.ready();
    return app;
  }

  it("a JSON body: masked as it goes; a text body too", async () => {
    register(...VALUES, A, B);
    const app = await hookApp({ text: RAWS, list: [RAWS, CHAIN] });
    const r = await app.inject({ method: "GET", url: "/x" });
    expect(r.statusCode).toBe(200);
    expect(holds(r.body)).toBe(false);
    expect(r.body).toContain("뒷말");
    await app.close();
    const t = await hookApp(`글 ${CHAIN}`, "text/plain");
    const rt = await t.inject({ method: "GET", url: "/x" });
    expect(holds(rt.body)).toBe(false);
    await t.close();
  });

  it("one a known value cannot be taken out of: the fixed error (500), never the value", async () => {
    register(ACROSS);
    const app = await hookApp({ a: "alpha", b: "omega297" });
    const r = await app.inject({ method: "GET", url: "/x" });
    expect(r.statusCode).toBe(500);
    expect(r.json()).toEqual({ error: SECRET_BLOCKED });
    await app.close();
  });

  it("SSE: each form masked in the frame; one that cannot be: no frame (the stream ends)", () => {
    register(...VALUES, A, B);
    const frame = sseFrame("meeting", { text: RAWS, chain: CHAIN }, 7)!;
    expect(frame.startsWith("id: 7\nevent: meeting\ndata: ")).toBe(true);
    expect(holds(frame)).toBe(false);
    register(ACROSS);
    expect(sseFrame("meeting", { a: "alpha", b: "omega297" })).toBeUndefined();
  });

  it("nothing registered: frames and bodies byte for byte as before (C8)", () => {
    const data = { text: RAWS, n: 1 };
    expect(sseFrame("x", data, 1)).toBe(`id: 1\nevent: x\ndata: ${JSON.stringify(data)}\n\n`);
  });
});

describe("model-bound JSON the server builds (C3)", () => {
  it("the dreaming request and the research notes hold no form; a turn with one left is refused (textHolds)", () => {
    register(...VALUES);
    const req = dreamingRequest(
      [{ kind: "memory", editable: true, items: [{ ref: "m1", text: RAWS }] }] as never,
      [
        {
          ref: "msg-1",
          source: { messageId: "x" },
          seq: 1,
          text: RAWS,
          docs: new Set(),
          queued: false,
        } as never,
      ],
    );
    expect(holds(req)).toBe(false);
    expect(textHolds(req)).toBe(false);
    const notes = notesBlock([{ id: "n1", claim: RAWS, quote: RAWS } as never]);
    expect(holds(notes)).toBe(false);
    register('alpha297"}\n{"note":"omega');
    expect(textHolds('{"claim":"alpha297"}\n{"note":"omega"}')).toBe(true);
    // A server number's chance match (digits only) is not a reason to refuse.
    register("12345678");
    expect(textHolds('{"page":12345678}')).toBe(false);
  });
});

describe("blocked payloads end safely, with a fixed code only (C6)", () => {
  it("a message's parts a value cannot be taken out of: not written (append refuses, an update keeps what it had)", async () => {
    const { app, f } = await runApp(() => []);
    const conv = app.conversations!.create(f.users.owner.id);
    const msg = app.conversations!.append(conv.id, {
      role: "assistant",
      parts: [{ type: "text", text: "처음" }],
    });
    // Only the parts' JSON structure holds it (keys and syntax): no field can be masked.
    register('[{"type":"text","text":"');
    expect(() =>
      app.conversations!.append(conv.id, { role: "assistant", parts: [{ type: "text", text: "둘째" }] }),
    ).toThrow(SecretBlocked);
    app.conversations!.updateMessage(msg.id, { parts: [{ type: "text", text: "바뀜" }] });
    const parts = app.conversations!.messageById(msg.id)!.parts as MessagePart[];
    expect(parts).toEqual([{ type: "text", text: "처음" }]);
  });

  it("finalParts: a part a match touches is replaced by a masked text part, checked again", () => {
    register('alpha297"},{"type":"text","text":"omega');
    const parts: MessagePart[] = [
      { type: "text", text: "alpha297" },
      { type: "text", text: "omega" },
    ];
    const r = finalParts(parts, { parse: (v) => v as MessagePart[] });
    expect(r.ok).toBe(true);
    expect(holds(JSON.stringify(r.ok && r.value))).toBe(false);
  });
});

describe("rows stored before the fix are cleaned by the start's rescrub (C7)", () => {
  async function withRows(fill: (db: Db) => void) {
    const db = createTestDb();
    db.$client.pragma("foreign_keys = OFF");
    fill(db);
    db.$client.pragma("foreign_keys = ON");
    return db;
  }

  it("JSON columns, a cut file's locators and run events: masked or a neutral value; the clean-up checkpointed", async () => {
    const parts = JSON.stringify([{ type: "text", text: RAWS }]);
    const deep = JSON.stringify({ text: RAWS });
    const db = await withRows((d) => {
      const sql = d.$client;
      sql
        .prepare(
          "insert into messages (id, conversation_id, seq, role, parts, search_text, status, revision, active, created_at) values ('m1','c1',1,'assistant',?,'',  'complete', 1, 1, 0)",
        )
        .run(parts);
      sql
        .prepare(
          "insert into research_jobs (id, conversation_id, owner_id, message_id, status, backend, question, file_ids, plan, state, created_at, updated_at) values ('r1','c1','u1','m1','planning','claude-code','q','[]',?,?,0,0)",
        )
        .run(deep, deep);
      sql
        .prepare(
          "insert into file_segments (file_id, seq, unit, locator, text, marks, approximate, cut, ends_early) values ('f1', 0, 'page', ?, '본문', null, 0, 1, 0)",
        )
        .run(JSON.stringify({ page: 1, sheet: RAWS }));
      sql
        .prepare("insert into run_events (run_id, seq, data, created_at) values ('run1', 0, ?, 0)")
        .run(JSON.stringify({ type: "delta", messageId: "m1", partIndex: 0, text: RAWS }));
    });
    register(...VALUES);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db, logger: false });
    apps.push(app);
    await app.storedRescrub!.idle();
    const sql = db.$client;
    const msg = sql.prepare("select parts from messages where id = 'm1'").get() as { parts: string };
    expect(holds(msg.parts)).toBe(false);
    expect(msg.parts).toContain("뒷말");
    const job = sql.prepare("select plan, state from research_jobs where id = 'r1'").get() as {
      plan: string;
      state: string;
    };
    expect(holds(job.plan)).toBe(false);
    expect(holds(job.state)).toBe(false);
    const loc = sql.prepare("select locator, text from file_segments where file_id = 'f1'").get() as {
      locator: string;
      text: string;
    };
    expect(holds(loc.locator)).toBe(false);
    expect(loc.text).toBe("본문"); // a cut unit's text waits for its re-extraction
    const ev = sql.prepare("select data from run_events where run_id = 'run1'").get() as { data: string };
    expect(holds(ev.data)).toBe(false);
    // idle() resolves only once the files are clean: the clean-up marker is gone.
    expect(
      sql.prepare("select 1 from settings where key = 'secrets.file_cleanup_pending'").get(),
    ).toBeUndefined();
  });

  it("a row not clean even with its neutral value: not done — its count logged, the values looked for again", async () => {
    const neutral = JSON.stringify([{ type: "text", text: KNOWN_PLACEHOLDER }]);
    const db = await withRows((d) =>
      d.$client
        .prepare(
          "insert into messages (id, conversation_id, seq, role, parts, search_text, status, revision, active, created_at) values ('m1','c1',1,'assistant',?,'','complete',1,1,0)",
        )
        .run(neutral),
    );
    register(neutral);
    const logs = new PassThrough();
    let out = "";
    logs.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db, logStream: logs });
    apps.push(app);
    await vi.waitFor(() => expect(out).toContain("secrets.rescrub_unfixed"), { timeout: 10_000 });
    expect(out).not.toContain(neutral);
    expect(app.storedRescrub!.failed()).toBeGreaterThan(0);
  });
});

describe("MCP results and Codex's JSON-RPC lines (C3)", () => {
  it("MCP: every result goes as checked JSON text — `echo_time` (a user's name the package puts in) holds no form", async () => {
    register(...VALUES);
    const tokens = new McpTokens();
    const svc = new McpService(
      tokens,
      { byId: () => ({ id: "u-mom", name: RAWS, active: true }) as never },
      {
        now: () => new Date("2026-12-13T03:04:05Z"),
        timeZone: "Asia/Seoul",
      },
    );
    closers.push(() => svc.close());
    const { url } = await svc.endpoint();
    const token = tokens.issue({ userId: "u-mom", conversationId: "c1", runId: "r1" });
    const client = new Client({ name: "t297", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    closers.push(() => client.close());
    const r = (await client.callTool({ name: "echo_time", arguments: {} })) as {
      content: { text: string }[];
    };
    const text = r.content[0]!.text;
    expect(text).toContain("뒷말");
    expect(holds(text)).toBe(false);
  });

  it("Codex: the lines with words (instructions, history, the turn) hold no form; the login line hands its key as it is", async () => {
    const key = "sk-proj-T297KEY" + "x".repeat(30);
    register(...VALUES, key);
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-297-"));
    closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const log = newLog();
    const model = CODEX_MODELS[0]!.id;
    const a = new CodexAdapter({
      connection: () => ({ id: "c1", dir: path.join(root, "conn"), auth: { kind: "api_key", apiKey: key } }),
      // The turn's text arrives masked: the recording is under that text.
      spawn: replaySpawn({ [maskSerialized(RAWS)]: [cx.delta("ok"), cx.completed("completed")] }, log),
      bundledCatalog: async () => ({
        models: CODEX_MODELS.map((m) => ({ slug: m.id, base_instructions: "You are Codex." })),
      }),
      executable: "/nonexistent/codex",
    });
    const s = await a.start({
      conversationId: "c-297",
      userId: "u-mom",
      history: [{ role: "user", parts: [{ type: "text", text: RAWS }] }],
      systemPrompt: `지침 ${RAWS}`,
      model,
      tools: ["echo_time"],
      mcp: { url: "http://127.0.0.1:45678/mcp", token: "run-token-297" },
    } as unknown as StartContext);
    const seen: unknown[] = [];
    for await (const e of s.turn({ text: RAWS, model }).events) seen.push(e);
    expect(log.errors).toEqual([]);
    expect(log.requests.map((r) => r.method)).toEqual(expect.arrayContaining(["thread/start", "turn/start"]));
    const login = log.lines.filter((l) => l.includes('"account/login/start"'));
    expect(login.length).toBe(1);
    expect(login[0]).toContain(key); // a credential for its own process, never checked
    for (const l of log.lines) if (!l.includes('"account/login/start"')) expect(holds(l)).toBe(false);
    expect(log.lines.join("\n")).toContain("뒷말");
  });
});

describe("web push (C2)", () => {
  it("the payload sent holds no form", async () => {
    register(...VALUES);
    const sent: string[] = [];
    const db = createTestDb();
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
      db,
      logger: false,
      masterKey: crypto.randomBytes(32),
      notifications: {
        sender: async (_t, payload) => void sent.push(payload),
        now: () => Date.UTC(2026, 11, 13, 3),
      },
    });
    apps.push(app);
    await app.ready();
    const user = app.users!.create({ email: "p297@n.test", name: "엄마", role: "member", passwordHash: "x" });
    const cookie = `al_session=${app.users!.createSession(user.id)}`;
    const local = { host: "localhost:3000", origin: "http://localhost:3000", [CSRF_HEADER]: "1", cookie };
    const tag = (await app.inject({ method: "GET", url: "/api/push/devices", headers: local })).json<{
      sessionTag: string;
    }>().sessionTag;
    const sub = await app.inject({
      method: "POST",
      url: "/api/push/devices",
      headers: local,
      payload: {
        endpoint: "https://fcm.googleapis.com/fcm/send/d297",
        keys: { p256dh: "B".repeat(87), auth: "A".repeat(22) },
        label: "Android · Chrome",
        sessionTag: tag,
      },
    });
    expect(sub.statusCode).toBeLessThan(300);
    app.notifications!.publish(user.id, {
      kind: "schedule_succeeded",
      scheduleName: RAWS.slice(0, 60),
      summary: RAWS,
      url: "/",
    });
    await app.notifications!.settled();
    expect(sent.length).toBe(1);
    expect(holds(sent[0]!)).toBe(false);
  });
});

describe("the column registry (C1, C7, C9)", () => {
  it("every JSON column rescrubbed as JSON (deep, parts) names where its final check is written — and only those", () => {
    const json = Object.entries(TEXT_COLUMNS)
      .filter(([, r]) => "rescrub" in r && (r.rescrub === "deep" || r.rescrub === "parts"))
      .map(([k]) => k)
      .sort();
    expect(Object.keys(FINAL_JSON_COLUMNS).sort()).toEqual(json);
  });
});
