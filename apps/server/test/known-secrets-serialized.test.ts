import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import zlib from "node:zlib";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { startMcpServer, type McpHost } from "@agentlee/mcp-tools";
import {
  ComposeTimeline,
  CSRF_HEADER,
  FileLocator,
  FileViewResponse,
  MessagePart,
  placeTablePart,
  ResearchPlan,
  type DiscussionPlan,
  type DiscussionTurn,
  type Run,
  type StreamEvent,
} from "@agentlee/shared";
import { buildApp, type BuildOptions } from "../src/app.js";
import { CitationStore } from "../src/citations/store.js";
import { loadConfig } from "../src/config.js";
import { ConversationStore } from "../src/conversations/store.js";
import { UserStore } from "../src/auth/users.js";
import { AppEvents } from "../src/events.js";
import { createTestDb, openDb, runMigrations, type Db } from "../src/db/client.js";
import { dreamingDate } from "../src/dreaming/engine.js";
import { DREAMING_MARKER, dreamingRequest } from "../src/dreaming/prompt.js";
import { inProcessExtractor, ocrCapability } from "../src/files/extract.js";
import { forgetCitedTextHashes, scrubFile, type Mark } from "../src/files/scrub.js";
import { FileTools } from "../src/files/text.js";
import { maskTranslationTexts } from "../src/meetings/translate.js";
import { realClock } from "../src/research/clock.js";
import { discussionPlanOf, discussionStateOf } from "../src/research/discussion.js";
import { notesBlock } from "../src/research/prompts.js";
import { runStep } from "../src/research/step.js";
import {
  planOf,
  ResearchStore,
  stateOf,
  type DiscussionState,
  type JobState,
} from "../src/research/store.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import {
  defaultScript,
  FakeRuntime,
  releaseGate,
  type FakeScript,
  type FakeStep,
} from "../src/runtime/fake.js";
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
import { CLEANUP_PENDING_KEY, StoredRescrub } from "../src/secrets/rescrub.js";
import {
  blockedResult,
  finalHits,
  maskSerialized,
  MEETING_STREAM_NUMBERS,
  REPLACED_COLUMNS,
  replacementOf,
  scrubArrayForJson,
  scrubForJson,
  SECRET_BLOCKED,
  SecretBlocked,
  storedJson,
  storedParts,
  textHolds,
  toolResultFinal,
} from "../src/secrets/serialized.js";
import { openSse, sseFrame } from "../src/sse.js";
import { loggerOptions } from "../src/logging.js";
import { applyEvent, emptyLive } from "../../web/src/chat/stream.js";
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

  it("number tokens are checked too: only a field the payload declares the server's is a chance match (P1-6)", () => {
    register("12345678");
    // Any number — a model's chart value, a tool's output — holding it: refused (a number is never rewritten here).
    expect(scrubForJson({ at: 1765612345678, text: "ok" }).ok).toBe(false);
    expect(scrubForJson({ points: [1, 12345678] }).ok).toBe(false);
    // A meeting stream's own times and counters: not counted (the server made them).
    const v = { view: { startedAt: 1765612345678, version: 3 }, text: "ok" };
    const r = scrubForJson(v, { serverNumbers: MEETING_STREAM_NUMBERS });
    expect(r.ok && r.value).toBe(v);
    // The same digits in a string of that payload are masked as ever.
    const w = scrubForJson(
      { view: { startedAt: 1 }, text: "번호 12345678 끝" },
      { serverNumbers: MEETING_STREAM_NUMBERS },
    );
    expect(w.ok && JSON.stringify(w.value)).not.toContain("12345678");
    // A frame of a stream that declares none: the stream ends; the meeting stream's: sent.
    expect(sseFrame("x", { at: 1765612345678 })).toBeUndefined();
    expect(sseFrame("meeting", v, 1, MEETING_STREAM_NUMBERS)).toContain("1765612345678");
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
    const schema = (v: unknown) => (v as { kind?: unknown }).kind === FORMS[0]![2];
    expect(scrubForJson({ kind: FORMS[0]![2] }, { spec: { schema } }).ok).toBe(false);
    // Without a schema the same masking is kept (a string changed, nothing else).
    expect(scrubForJson({ kind: FORMS[0]![2] }).ok).toBe(true);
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

async function runApp(steps: () => FakeStep[], extra: Partial<BuildOptions> = {}) {
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ script: steps }));
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    ...extra,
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

/** A valid plan and checkpoint whose words hold every raw form. */
const PLAN: ResearchPlan = ResearchPlan.parse({
  title: `계획 ${FORMS[1]![2]} 제목`,
  subQuestions: [
    { id: "q1", question: `첫 질문 ${RAWS}`, scope: "web" },
    { id: "q2", question: "둘째 질문", scope: "files" },
  ],
  estimateMinutes: 10,
  backend: "claude",
});
const STATE = (page = 3): JobState => ({
  stage: "research",
  round: 0,
  reflected: -1,
  timedOut: false,
  questions: [
    {
      id: "q1",
      question: `첫 질문 ${RAWS}`,
      scope: "web",
      round: 0,
      status: "done",
      sources: 1,
      dropped: 0,
      found: [{ id: "n1", claim: `주장 ${RAWS}`, quote: `인용 ${RAWS}`, page }],
    },
  ],
});

describe("hand-serialized JSON columns, held to their structure (C1, C6, P1-1)", () => {
  async function job() {
    const { app, db, f } = await runApp(() => []);
    const conv = app.conversations!.create(f.users.owner.id);
    const msg = app.conversations!.append(conv.id, { role: "assistant", parts: [] });
    const store = new ResearchStore(db);
    const row = store.create({
      conversationId: conv.id,
      ownerId: f.users.owner.id,
      messageId: msg.id,
      question: "질문",
      fileIds: [],
      backend: "claude-code",
    });
    const read = () => store.get(row.id)!;
    return { app, db, store, id: row.id, read };
  }

  it("research plan and state: masked as stored, still a plan and a checkpoint the reader takes", async () => {
    register(...VALUES);
    const { store, id, read } = await job();
    store.update(id, { plan: PLAN, state: STATE() });
    const row = read();
    expect(holds(row.plan!)).toBe(false);
    expect(holds(row.state)).toBe(false);
    // The reader's own parse: the plan comes back (not null), its words masked, its structure as it was.
    const plan = planOf(row);
    expect(plan).not.toBeNull();
    expect(plan!.subQuestions.map((q) => [q.id, q.scope])).toEqual([
      ["q1", "web"],
      ["q2", "files"],
    ]);
    expect(plan!.title).toContain("제목");
    expect(plan!.subQuestions[0]!.question).toContain(KNOWN_PLACEHOLDER);
    const state = stateOf(row);
    expect(state.questions[0]!.found[0]).toMatchObject({ id: "n1", page: 3 });
    expect(state.questions[0]!.found[0]!.claim).toContain("뒷말");
  });

  it("a 토론's plan and checkpoint (#665): the names, what they care about, each text's four fields and each part asked and answered (#721) masked, by a write and by the clean-up alike", async () => {
    const texts = {
      line: `줄 ${RAWS}`,
      body: `글 ${RAWS}`,
      changed: `바꾼 ${RAWS}`,
      objection: `남는 ${RAWS}`,
    };
    const plan: DiscussionPlan = {
      title: `제목 ${RAWS}`,
      mode: "analyze",
      people: [
        { id: "p1", name: `이름 ${RAWS}`, care: `보는 것 ${RAWS}`, against: false },
        { id: "p2", name: "둘", care: "그대로인 글", against: true },
      ],
      estimateMinutes: 4,
      gather: ["그대로인 줄", `찾을 것 ${RAWS}`],
    };
    const turn: DiscussionTurn = { person: "p1", round: 1, status: "done", ...texts };
    const other: DiscussionTurn = {
      ...turn,
      person: "p2",
      line: "줄",
      body: "그대로인 글",
      changed: "",
      objection: "",
    };
    const asks = (masked: string): DiscussionState["asks"] => [
      {
        person: "p1",
        status: "done",
        parts: [
          { to: [], text: "그대로인 글" },
          { to: ["p2"], text: masked },
        ],
      },
      { person: "p2", status: "missing", parts: [] },
    ];
    const answers = (masked: string): DiscussionState["answers"] => [
      { person: "p1", status: "done", parts: [] },
      {
        person: "p2",
        status: "done",
        parts: [
          { q: "p1-2", text: masked },
          { q: null, text: "그대로인 글" },
        ],
      },
    ];
    const words = `@둘: ${RAWS} 뒷말`;
    const item = {
      claim: "그대로인 말",
      quote: "그대로인 구절",
      title: "제목",
      site: "이름",
      url: "https://a.test/1",
      publishedAt: null,
    };
    const found = { status: "done" as const, at: 7, missing: [2], dropped: 3, cut: true };
    const material: NonNullable<DiscussionState["material"]> = {
      ...found,
      items: [
        item,
        {
          claim: `말 ${RAWS}`,
          quote: `구절 ${RAWS}`,
          title: `제목 ${RAWS}`,
          site: `이름 ${RAWS}`,
          url: `https://a.test/?q=${RAWS}`,
          publishedAt: `2027 ${RAWS}`,
        },
      ],
    };
    const state: DiscussionState = {
      turns: [turn, other],
      asks: asks(words),
      answers: answers(words),
      material,
      closing: true,
      document: true,
    };
    const { app, store, id, read } = await job();
    const masked = () => {
      const row = read();
      expect(holds(row.plan!)).toBe(false);
      expect(holds(row.state)).toBe(false);
      const p = discussionPlanOf(row)!;
      expect(p.people.map((x) => [x.id, x.against])).toEqual([
        ["p1", false],
        ["p2", true],
      ]);
      expect(p.people[1]).toEqual(plan.people[1]);
      for (const x of [p.title, p.people[0]!.name, p.people[0]!.care]) expect(x).toContain(KNOWN_PLACEHOLDER);
      expect(p.gather).toEqual(["그대로인 줄", expect.stringMatching(/^찾을 것 .*\[숨김\]/s)]);
      const s = discussionStateOf(row);
      // What was gathered (C18): its words alone, each in its place; the rest to the letter.
      const { items, ...rest } = s.material!;
      expect(rest).toEqual(found);
      expect(items[0]).toEqual(item);
      for (const [k, v] of Object.entries(items[1]!)) {
        expect(v, k).toContain(KNOWN_PLACEHOLDER);
        expect(v!.slice(0, 2), k).toBe(material.items[1]![k as "claim"].slice(0, 2));
      }
      expect([s.turns[1], s.closing, s.document]).toEqual([other, true, true]);
      expect(s.turns[0]).toMatchObject({ person: "p1", round: 1, status: "done" });
      for (const k of ["line", "body", "changed", "objection"] as const) {
        expect(s.turns[0]![k]).toContain(KNOWN_PLACEHOLDER);
        expect(s.turns[0]![k].slice(0, 2)).toBe(texts[k].slice(0, 2));
      }
      // The words alone: whose they are and what they answer is to the letter as it was.
      const text = s.asks![0]!.parts[1]!.text;
      expect(text).toMatch(/^@둘: .*\[숨김\].* 뒷말$/s);
      expect([s.asks, s.answers]).toEqual([asks(text), answers(text)]);
    };
    // Stored before the values are known, then masked where it is.
    store.update(id, { plan, state });
    register(...VALUES);
    await app.storedRescrub!.idle();
    masked();
    store.update(id, { plan, state });
    masked();
  });

  it("a fixed key or a structural number holding a value: never rewritten — the write is refused, the row as it was", async () => {
    const { store, id, read } = await job();
    store.update(id, { plan: PLAN, state: STATE() });
    const before = read();
    // A key of the plan's own schema.
    register("estimateMinutes");
    expect(() => store.update(id, { plan: PLAN })).toThrow(SecretBlocked);
    knownSecrets.remove(registered.pop());
    // A number of the checkpoint (a column without a schema: only its strings may change).
    register("12345678");
    expect(() => store.update(id, { state: STATE(12345678) })).toThrow(SecretBlocked);
    const after = read();
    expect([after.plan, after.state]).toEqual([before.plan, before.state]);
  });

  it("a message part a value breaks the structure of: replaced by a masked text part — the rest kept, every part valid", async () => {
    const { app, db, f } = await runApp(() => []);
    const conv = app.conversations!.create(f.users.owner.id);
    register("12345678");
    const row = app.conversations!.append(conv.id, {
      role: "assistant",
      parts: [
        { type: "text", text: "앞 12345678 뒤" },
        { type: "artifact_ref", artifactId: "a297", version: 12345678 },
        { type: "artifact_ref", artifactId: "a298", version: 2 },
      ],
    });
    const stored = JSON.parse(
      (db.$client.prepare("select parts from messages where id = ?").get(row.id) as { parts: string }).parts,
    ) as unknown;
    expect(MessagePart.array().safeParse(stored).success).toBe(true);
    expect(stored).toEqual([
      { type: "text", text: `앞 ${KNOWN_PLACEHOLDER} 뒤` },
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "artifact_ref", artifactId: "a298", version: 2 },
    ]);
  });

  it("storedJson: a key is never rewritten; a number where the schema wants one is not kept", () => {
    register(FORMS[1]![1], "12345678");
    expect(storedJson({ [`k ${FORMS[1]![2]}`]: 1 }).ok).toBe(false);
    const loc = { kind: "page", page: 12345678 };
    expect(storedJson(loc, { column: "file_segments.locator" }).ok).toBe(false);
    // The same masking where the schema takes it (free content): kept.
    expect(storedJson({ any: 12345678 }, { spec: { schema: () => true, free: { any: "any" } } })).toEqual({
      ok: true,
      value: { any: KNOWN_PLACEHOLDER },
    });
  });
});

describe("a finance note's later lines (`more`, #400): a value registered after the answer was stored", () => {
  it("only its characters are masked, in the stored message and the stored update — every line stays", async () => {
    const [NAME, LABEL] = ["SYN400name", "SYN400label"];
    /** Fourteen lines (two days of seven providers): the thirteenth and fourteenth are in `more`. */
    const sources = ["가", "나", "다", "라", "마", "바", `사 ${NAME}`].flatMap((source) =>
      ["2026-12-18", "2026-12-17"].map((day) => ({
        source,
        asOf: `${day}T16:00:00-05:00`,
        timeZone: "America/New_York",
        delayed: false,
        kind: "close",
        label: `${source} · ${day} 16:00 ET 종가`,
      })),
    );
    sources[13]!.label += ` ${LABEL} 끝`;
    const { app, db, send, waitRun } = await runApp(
      () => [{ tool: "us_quote", ms: 0, input: {}, output: { sources } }, { text: "3달러예요." }],
      { rescrub: { delayMs: 0 } },
    );
    const { run } = await send("go");
    expect((await waitRun(run.id)).status).toBe("done");
    /** The note as the message holds it, and as its update event does. */
    const stored = () => {
      const message = app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
      const events = db.$client.prepare("select data from run_events where run_id = ?").all(run.id) as {
        data: string;
      }[];
      return {
        raw: [JSON.stringify(message), ...events.map((e) => e.data)],
        notes: [
          ...message,
          ...events
            .map((e) => JSON.parse(e.data) as StreamEvent)
            .flatMap((e) => (e.type === "part_update" ? [e.part] : [])),
        ].filter((p) => p.type === "finance_note"),
      };
    };
    const before = stored().notes;
    expect(before.map((n) => [n.sources, n.more])).toEqual(
      Array(2).fill([sources.slice(0, 12), sources.slice(12)]),
    );

    register(NAME, LABEL);
    await app.storedRescrub!.idle();
    const after = stored();
    for (const text of after.raw) expect(holds(text)).toBe(false);
    const masked = (text: string) =>
      text.replaceAll(NAME, KNOWN_PLACEHOLDER).replaceAll(LABEL, KNOWN_PLACEHOLDER);
    expect(after.notes).toEqual(
      before.map((n) => ({
        ...n,
        more: n.more!.map((s) => ({ ...s, source: masked(s.source), label: masked(s.label) })),
      })),
    );
  });
});

describe("ids and structure fields stay byte for byte — only body text is masked (C1, C6, PR #346 r2)", () => {
  /** Registered inside ids only: a value a string schema would take masked. */
  const ID = "SYNID297x";

  it("a message part: a file chip whose id holds it is replaced, one whose name holds it masked — its id kept", async () => {
    register(ID);
    const { app, db, f } = await runApp(() => []);
    const conv = app.conversations!.create(f.users.owner.id);
    const row = app.conversations!.append(conv.id, {
      role: "assistant",
      parts: [
        { type: "file_ref", fileId: `f-${ID}`, name: "보고서.pdf" },
        { type: "file_ref", fileId: "f-2", name: `보고서 ${ID}.pdf` },
        { type: "artifact_ref", artifactId: `a-${ID}`, version: 1 },
        { type: "research", jobId: `r-${ID}` },
      ],
    });
    const stored = JSON.parse(
      (db.$client.prepare("select parts from messages where id = ?").get(row.id) as { parts: string }).parts,
    ) as unknown;
    expect(MessagePart.array().safeParse(stored).success).toBe(true);
    expect(stored).toEqual([
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "file_ref", fileId: "f-2", name: `보고서 ${KNOWN_PLACEHOLDER}.pdf` },
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "text", text: KNOWN_PLACEHOLDER },
    ]);
  });

  it("a run event: its text masked, its message id never — an event whose id holds it is not kept", () => {
    register(ID);
    const delta = storedJson(
      { type: "delta", messageId: "m-1", partIndex: 0, text: `글 ${ID}` },
      { column: "run_events.data", tail: false },
    );
    expect(delta).toEqual({
      ok: true,
      value: { type: "delta", messageId: "m-1", partIndex: 0, text: `글 ${KNOWN_PLACEHOLDER}` },
    });
    for (const e of [
      { type: "done", messageId: `m-${ID}`, status: "complete" },
      { type: "delta", messageId: `m-${ID}`, partIndex: 0, text: "글" },
      { type: "tool_end", messageId: "m-1", callId: `c-${ID}`, output: { ok: true } },
    ])
      expect(storedJson(e, { column: "run_events.data", tail: false }).ok, e.type).toBe(false);
    // A tool's output is free content: masked there.
    expect(
      storedJson(
        { type: "tool_end", messageId: "m-1", callId: "c-1", output: { id: `x-${ID}` } },
        { column: "run_events.data", tail: false },
      ),
    ).toEqual({
      ok: true,
      value: { type: "tool_end", messageId: "m-1", callId: "c-1", output: { id: `x-${KNOWN_PLACEHOLDER}` } },
    });
  });

  it("a research plan, a checkpoint and a timeline: a reference holding it refuses the write; body text masked", async () => {
    register(ID);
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
    const withId = {
      ...PLAN,
      subQuestions: [{ ...PLAN.subQuestions[0]!, id: `q${ID}`.slice(0, 16) }, PLAN.subQuestions[1]!],
    };
    expect(() => store.update(job.id, { plan: withId })).toThrow(SecretBlocked);
    const note = STATE();
    note.questions[0]!.found[0]!.id = `n-${ID}`;
    expect(() => store.update(job.id, { state: note })).toThrow(SecretBlocked);
    const named = STATE();
    named.questions[0]!.found[0]!.claim = `주장 ${ID}`;
    store.update(job.id, { plan: { ...PLAN, title: `제목 ${ID}` }, state: named });
    const row = store.get(job.id)!;
    expect(planOf(row)!.title).toBe(`제목 ${KNOWN_PLACEHOLDER}`);
    expect(stateOf(row).questions[0]!.found[0]).toMatchObject({
      id: "n1",
      claim: `주장 ${KNOWN_PLACEHOLDER}`,
    });
    expect(() =>
      app.media!.compose.recordEnded({
        conversationId: conv.id,
        ownerId: f.users.owner.id,
        messageId: msg.id,
        timeline: { clips: [{ fileId: `f-${ID}`, durationSec: 2 }] },
      }),
    ).toThrow(SecretBlocked);
  });

  it("the rescrub: an event whose message id holds it is left out (no stand-in event), the others kept", async () => {
    const db = createTestDb();
    db.$client.pragma("foreign_keys = OFF");
    const add = db.$client.prepare(
      "insert into run_events (run_id, seq, data, created_at) values ('run1', ?, ?, 0)",
    );
    add.run(0, JSON.stringify({ type: "delta", messageId: "m-1", partIndex: 0, text: "앞" }));
    add.run(1, JSON.stringify({ type: "done", messageId: `m-${ID}`, status: "complete" }));
    db.$client.pragma("foreign_keys = ON");
    register(ID);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db, logger: false });
    apps.push(app);
    await app.storedRescrub!.idle();
    expect(db.$client.prepare("select seq, data from run_events order by seq").all()).toEqual([
      { seq: 0, data: JSON.stringify({ type: "delta", messageId: "m-1", partIndex: 0, text: "앞" }) },
    ]);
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
    // Digits only count too (P1-6): a turn carries user and model text.
    register("12345678");
    expect(textHolds('{"page":12345678}')).toBe(true);
    expect(textHolds("번호 12345678 끝")).toBe(true);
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

  it("storedParts: a part a match touches is replaced by a masked text part, checked again", () => {
    // Begins in the structure between two parts: no field can be masked to take it out.
    register('"},{"type":"text","text":"omega297');
    const parts: MessagePart[] = [
      { type: "text", text: "alpha" },
      { type: "text", text: "omega297" },
      { type: "text", text: "keep" },
    ];
    const r = storedParts(parts);
    expect(r.ok).toBe(true);
    const out = r.ok ? r.value : [];
    expect(holds(JSON.stringify(out))).toBe(false);
    expect(out).toEqual([
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "text", text: "keep" },
    ]);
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

  it("JSON columns, a cut file's locators and run events: masked in place, still of their form; the clean-up checkpointed", async () => {
    const parts = JSON.stringify([{ type: "text", text: RAWS }]);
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
        .run(JSON.stringify(PLAN), JSON.stringify(STATE()));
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
    const job = sql.prepare("select * from research_jobs where id = 'r1'").get() as {
      plan: string;
      state: string;
    };
    expect(holds(job.plan)).toBe(false);
    expect(holds(job.state)).toBe(false);
    // Still what the readers take (P1-1): the plan parses, the checkpoint keeps its numbers.
    const plan = planOf({ plan: job.plan } as never);
    expect(plan?.subQuestions.map((q) => q.id)).toEqual(["q1", "q2"]);
    expect(stateOf({ state: job.state } as never).questions[0]!.found[0]).toMatchObject({
      id: "n1",
      page: 3,
    });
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

  it("a row that cannot be masked in place: exactly its column's approved replacement; a file's citations written again through the check", async () => {
    const REV = "e".repeat(64);
    const across = (o: object) => JSON.stringify({ ...o, a: "alpha", b: "omega297" });
    const db = await withRows((d) => {
      const sql = d.$client;
      const msg = sql.prepare(
        "insert into messages (id, conversation_id, seq, role, parts, search_text, status, revision, active, created_at) values (?,'c1',?,'assistant',?,'','complete',1,1,0)",
      );
      msg.run("m1", 1, JSON.stringify([{ type: "text", text: "x", a: "alpha", b: "omega297" }]));
      sql
        .prepare(
          "insert into research_jobs (id, conversation_id, owner_id, message_id, status, backend, question, file_ids, plan, state, created_at, updated_at) values ('r1','c1','u1','m1','planning','claude-code','q','[]',?,?,0,0)",
        )
        .run(across({ title: "t" }), across({ stage: "plan" }));
      sql
        .prepare(
          "insert into compose_jobs (id, conversation_id, owner_id, message_id, run_id, status, timeline_json, duration_ms, width, height, clips, subtitles, boot, created_at, updated_at) values ('j1','c1','u1','m1','r','failed',?,0,0,0,1,0,'b',0,0)",
        )
        .run(across({ clips: [] }));
      const cite = sql.prepare(
        `insert into citations (id, run_id, conversation_id, user_id, n, source_id, status, snippet, snippet_key, quote,
           file_id, locator, unit_hash, complete) values (?, 'run1', 'c1', 'u1', ?, null, 'verified', 's', ?, null, ?, ?, null, 1)`,
      );
      cite.run("cit-a", 1, "k1", "f1", across({ kind: "page" }));
      // A file whose text a plain value is in: its rescrub drops this citation's check hash — the fields left side by
      // side then make the other value (`"page":7}`).
      cite.run(
        "cit-b",
        2,
        "k2",
        "f2",
        `{"fileId":"f2","fileRevision":"${REV}","kind":"page","page":7,"textHash":"${"d".repeat(64)}"}`,
      );
      const seg = sql.prepare(
        "insert into file_segments (file_id, seq, unit, locator, text, marks, approximate, cut, ends_early) values (?, 0, 'page', ?, ?, null, 0, ?, 0)",
      );
      seg.run("f1", across({ kind: "page" }), "본문", 1);
      seg.run("f2", JSON.stringify({ kind: "page", page: 7 }), "본문 PLAIN297xyz 끝", 0);
      sql
        .prepare("insert into run_events (run_id, seq, data, created_at) values ('run1', 0, ?, 0)")
        .run(across({ type: "delta", messageId: "m1", partIndex: 0, text: "x" }));
    });
    register(ACROSS, "PLAIN297xyz", '"page":7}');
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db, logger: false });
    apps.push(app);
    await app.storedRescrub!.idle();
    const sql = db.$client;
    const one = <T>(q: string) => sql.prepare(q).get() as T;
    expect(one<{ parts: string }>("select parts from messages where id = 'm1'").parts).toBe(
      JSON.stringify([{ type: "text", text: KNOWN_PLACEHOLDER }]),
    );
    expect(
      one<{ plan: string | null; state: string }>("select plan, state from research_jobs").plan,
    ).toBeNull();
    expect(one<{ state: string }>("select state from research_jobs").state).toBe("{}");
    expect(one<{ t: string }>("select timeline_json as t from compose_jobs").t).toBe("{}");
    expect(one<{ l: string | null }>("select locator as l from citations where id = 'cit-a'").l).toBeNull();
    expect(one<{ l: string | null }>("select locator as l from citations where id = 'cit-b'").l).toBeNull();
    // A unit's locator: no place (`{}` — the column cannot be empty; its one reader gives the no-location path).
    expect(one<{ l: string }>("select locator as l from file_segments where file_id = 'f1'").l).toBe("{}");
    expect(one<{ t: string }>("select text as t from file_segments where file_id = 'f2'").t).toBe(
      `본문 ${KNOWN_PLACEHOLDER} 끝`,
    );
    // An event that cannot be kept is left out (PR #346 r3, the user's decision): no stand-in a page would apply.
    expect(one<{ n: number }>("select count(*) as n from run_events").n).toBe(0);
    expect(app.storedRescrub!.failed()).toBe(0);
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

describe("web push (C2, C4)", () => {
  it("the payload sent holds no form and no value a mask made", async () => {
    register(...VALUES, A, B);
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
      summary: `${RAWS} ${CHAIN}`,
      url: "/",
    });
    await app.notifications!.settled();
    expect(sent.length).toBe(1);
    expect(holds(sent[0]!)).toBe(false);
  });
});

describe("an answer that cannot be stored: the run fails (C6, P1-4)", () => {
  /** Only the parts' JSON structure holds it (keys and syntax): no field can be masked. */
  const STRUCTURE = '[{"type":"text","text":"';

  async function heldRun(before: FakeStep[]) {
    const gate = `g297-${crypto.randomUUID()}`;
    closers.push(() => releaseGate(gate));
    const t = await runApp(() => [...before, { gate }, { text: "끝" }]);
    const { run } = await t.send("go");
    return { ...t, run, gate };
  }

  const finalState = (t: Awaited<ReturnType<typeof heldRun>>) => {
    const msg = t.app.conversations!.messageById(t.run.assistantMessageId)!;
    return { status: msg.status, parts: msg.parts };
  };

  it("with a partial answer stored before: failed, the message an error that keeps the part it had", async () => {
    const t = await heldRun([{ text: "처음 " }]);
    await vi.waitFor(() =>
      expect(t.app.conversations!.messageById(t.run.assistantMessageId)!.parts).toEqual([
        { type: "text", text: "처음 " },
      ]),
    );
    register(STRUCTURE);
    releaseGate(t.gate);
    const r = await t.waitRun(t.run.id);
    expect([r.status, r.errorCode]).toEqual(["failed", "runtime_error"]);
    expect(finalState(t)).toEqual({ status: "error", parts: [{ type: "text", text: "처음 " }] });
  });

  it("with nothing stored before: failed, no part at all", async () => {
    const t = await heldRun([]);
    await vi.waitFor(() => expect(t.app.runs!.get(t.run.id)?.status).toBe("running"));
    register(STRUCTURE);
    releaseGate(t.gate);
    const r = await t.waitRun(t.run.id);
    expect([r.status, r.errorCode]).toEqual(["failed", "runtime_error"]);
    expect(finalState(t)).toEqual({ status: "error", parts: [] });
  });
});

describe("right after a registration, before the rescrub (C2, P1-8)", () => {
  it("the messages answer and the run's SSE replay mask what the rows still hold", async () => {
    // The background rescrub waits (it would clean the rows first): what goes out is the final check's alone.
    const { app, db, headers, send, waitRun } = await runApp(() => [{ text: `${RAWS} 끝.` }], {
      rescrub: { delayMs: 600_000 },
    });
    const { run, conv } = await send("go");
    expect((await waitRun(run.id)).status).toBe("done");
    register(...VALUES);
    const parts = (
      db.$client.prepare("select parts from messages where id = ?").get(run.assistantMessageId) as {
        parts: string;
      }
    ).parts;
    expect(holds(parts)).toBe(true); // the stored row still holds them
    const msgs = await app.inject({ method: "GET", url: `/api/conversations/${conv.id}/messages`, headers });
    expect(msgs.statusCode).toBe(200);
    expect(msgs.body).toContain("뒷말");
    expect(holds(msgs.body)).toBe(false);
    const sse = await app.inject({ method: "GET", url: `/api/runs/${run.id}/events`, headers });
    expect(sse.body).toContain("event:");
    expect(holds(sse.body)).toBe(false);
  });
});

describe("citation locators (C1, C6, P1-5, P1-8)", () => {
  const REV = "c".repeat(64);
  function cites() {
    const db = createTestDb();
    const users = new UserStore(db, new AppEvents());
    const mom = users.create({ email: "m297@example.com", name: "엄마", role: "member", passwordHash: "x" });
    const conv = new ConversationStore(db).create(mom.id);
    const scope = { userId: mom.id, conversationId: conv.id, runId: crypto.randomUUID() };
    const locatorOf = (id: string) =>
      (db.$client.prepare("select locator from citations where id = ?").get(id) as { locator: string | null })
        .locator;
    return { db, store: new CitationStore(db), scope, locatorOf };
  }
  const SNIP = "파일의 구절이에요 열두 번째 칸";

  it("a new file citation, each of the five forms in its sheet name: stored masked, still a locator; a reference or a position holding one, none", () => {
    register(...VALUES, "12345678", "SYNID297x");
    const c = cites();
    const cell =
      (sheet: string, extra: object = {}) =>
      () => ({
        status: "verified" as const,
        quote: SNIP,
        locator: {
          fileId: "file-297",
          fileRevision: REV,
          kind: "cell_range" as const,
          sheet,
          range: "B2",
          sheetNo: 2,
          ...extra,
        } as FileLocator & { sheetNo: number },
      });
    const rowOf = (snippet: string) =>
      c.db.$client.prepare("select locator from citations where snippet = ?").get(snippet) as {
        locator: string | null;
      };
    for (const [name, , raw] of FORMS) {
      const snippet = `${SNIP} ${name}`;
      c.store.citeFile(c.scope, { fileId: "file-297", snippet }, cell(`표 ${raw} 끝`));
      const stored = rowOf(snippet).locator!;
      expect(holds(stored), name).toBe(false);
      const loc = JSON.parse(stored) as Record<string, unknown>;
      expect(FileLocator.safeParse(loc).success, name).toBe(true);
      // Only the sheet's name changed: the references and the place byte for byte.
      expect([loc.fileId, loc.fileRevision, loc.kind, loc.sheet, loc.range, loc.sheetNo], name).toEqual([
        "file-297",
        REV,
        "cell_range",
        `표 ${KNOWN_PLACEHOLDER} 끝`,
        "B2",
        2,
      ]);
    }
    // A position number holding a numeric value (the schema wants a number): the neutral value, null.
    c.store.citeFile(
      c.scope,
      { fileId: "file-297", snippet: `${SNIP} 숫자` },
      cell("표", { page: 12345678 }),
    );
    expect(rowOf(`${SNIP} 숫자`).locator).toBeNull();
    // A reference holding a value (PR #346 r2: a string schema would take `[숨김]` for a file id): none either.
    c.store.citeFile(
      c.scope,
      { fileId: "file-297", snippet: `${SNIP} 참조` },
      cell("표", { fileId: "f-SYNID297x" }),
    );
    expect(rowOf(`${SNIP} 참조`).locator).toBeNull();
  });

  it("dropping a check hash writes each locator through the final check — read back from SQLite", () => {
    const c = cites();
    const insert = c.db.$client.prepare(
      `insert into citations (id, run_id, conversation_id, user_id, n, source_id, status, snippet, snippet_key, quote,
         file_id, locator, unit_hash, complete) values (?, ?, ?, ?, ?, null, 'verified', ?, ?, ?, 'file-297', ?, null, 1)`,
    );
    c.db.$client.pragma("foreign_keys = OFF");
    const loc = (page: number) =>
      `{"fileId":"file-297","fileRevision":"${REV}","kind":"page","page":${page},"textHash":"${"d".repeat(64)}"}`;
    insert.run("cit-1", c.scope.runId, c.scope.conversationId, c.scope.userId, 1, SNIP, "k1", SNIP, loc(7));
    insert.run("cit-2", c.scope.runId, c.scope.conversationId, c.scope.userId, 2, SNIP, "k2", SNIP, loc(8));
    c.db.$client.pragma("foreign_keys = ON");
    // Only the fields left side by side once the hash goes make it (`"page":7}`).
    register('"page":7}');
    expect(holds(loc(7))).toBe(false);
    forgetCitedTextHashes(c.db.$client, "file-297");
    expect(c.locatorOf("cit-1")).toBeNull();
    const kept = JSON.parse(c.locatorOf("cit-2")!) as Record<string, unknown>;
    expect(kept).toEqual({ fileId: "file-297", fileRevision: REV, kind: "page", page: 8 });
    expect(FileLocator.safeParse(kept).success).toBe(true);
  });
});

/** A ZIP of stored entries — enough for an XLSX the extractor reads. */
function zipOf(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const n = Buffer.from(name, "utf8");
    const data = Buffer.from(text, "utf8");
    const crc = zlib.crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(n.length, 26);
    locals.push(local, n, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(n.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

/**
 * An XLSX of these sheets (name, one row of inline cells). A control character goes as a numeric character reference
 * (the extractor decodes `&#1;`… — not a surrogate's, which it refuses: XML forbids it).
 */
function xlsxOf(sheets: [string, string[]][]): Buffer {
  const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const SML = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
  const esc = (t: string) =>
    t
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/"/g, "&quot;")
      .replace(/[^\u0020-\u{10ffff}]/gu, (c) => `&#${c.charCodeAt(0)};`);
  const entries: Record<string, string> = {
    "[Content_Types].xml": "<Types/>",
    "xl/workbook.xml": `<workbook xmlns="${SML}" xmlns:r="${REL}"><sheets>${sheets
      .map(([name], i) => `<sheet name="${esc(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
      .join("")}</sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<Relationships>${sheets
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="${REL}/worksheet" Target="worksheets/s${i + 1}.xml"/>`,
      )
      .join("")}</Relationships>`,
  };
  sheets.forEach(([, cells], i) => {
    entries[`xl/worksheets/s${i + 1}.xml`] = `<worksheet xmlns="${SML}"><sheetData><row r="1">${cells
      .map((c, k) => `<c r="${String.fromCharCode(65 + k)}1" t="inlineStr"><is><t>${esc(c)}</t></is></c>`)
      .join("")}</row></sheetData></worksheet>`;
  });
  return zipOf(entries);
}

/** An app with the in-process extractor and a data folder of its own; `upload` sends a file as the owner. */
async function filesApp(extra: Partial<BuildOptions> = {}) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "x297-"));
  closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: path.join(dir, "data") }), {
    db,
    logger: false,
    extract: { runner: inProcessExtractor(() => ocrCapability(path.join(dir, "ocr"))) },
    ...extra,
  });
  apps.push(app);
  const f = await createFamily(app);
  const conv = app.conversations!.create(f.users.owner.id);
  const headers = {
    host: "localhost:3000",
    cookie: f.cookies.owner,
    origin: "http://localhost:3000",
    [CSRF_HEADER]: "1",
  };
  const upload = async (name: string, payload: Buffer) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conv.id}/files`,
      headers: {
        ...headers,
        "content-type": "application/octet-stream",
        "x-file-name": encodeURIComponent(name),
        "x-upload-id": crypto.randomUUID(),
      },
      payload,
    });
    expect(res.statusCode, res.body).toBe(201);
    const id = (res.json() as { id: string }).id;
    await app.fileExtracts!.idle();
    return id;
  };
  const locators = (fileId: string) =>
    (
      db.$client.prepare("select locator from file_segments where file_id = ? order by seq").all(fileId) as {
        locator: string;
      }[]
    ).map((r) => r.locator);
  return { app, db, f, conv, headers, upload, locators };
}

/** The forms an XLSX sheet name can carry: not a lone surrogate (no XML character reference or UTF-8 byte spells one). */
const SHEET_FORMS = FORMS.filter(([name]) => name !== "lone surrogate");

describe("extracted files (C1, P1-8)", () => {
  it("a unit's locator as the extraction stores it, each form an XLSX sheet name can carry: the name masked, the rest as it was", async () => {
    expect(SHEET_FORMS.map(([name]) => name)).toEqual([
      "doubled backslash",
      "backslash and quote",
      "control escape",
      "unicode escape",
    ]);
    register(...SHEET_FORMS.map(([, v]) => v));
    const t = await filesApp();
    const fileId = await t.upload(
      "book.xlsx",
      xlsxOf(SHEET_FORMS.map(([, , raw]): [string, string[]] => [`표 ${raw}`, ["가", "나"]])),
    );
    const locs = t.locators(fileId).map((l) => {
      expect(holds(l)).toBe(false);
      return JSON.parse(l) as Record<string, unknown>;
    });
    // One row a sheet, each sheet's name masked (so it did reach the store), its kind, number, row and range kept.
    expect(locs.map((l) => [l.kind, l.sheet, l.sheetNo, l.range])).toEqual(
      SHEET_FORMS.map((_, i) => ["cell_range", `표 ${KNOWN_PLACEHOLDER}`, i + 1, "A1:B1"]),
    );
  });

  it("a unit whose locator cannot be stored as it is: no place (`{}`) — not its kind, not its sheet", async () => {
    const t = await filesApp();
    const text = Buffer.from("첫 줄이에요\n둘째 줄이에요\n");
    const id = await t.upload("memo.txt", text);
    // A value only the whole locator's structure holds (what follows its kind: its place and the closing brace).
    const [whole] = t.locators(id) as [string];
    const after = whole.slice(whole.indexOf('"kind":"line"') + '"kind":"line"'.length);
    expect(after.length).toBeGreaterThanOrEqual(8);
    register(after);
    const again = await t.upload("memo2.txt", text);
    expect(t.locators(again)).toEqual(t.locators(id).map(() => "{}"));
  });

  it("a mask that makes another value, inside one marked line: masked again, the other lines' marks where they were (㉯)", () => {
    const reg = new KnownSecrets();
    reg.add(A);
    reg.add(B);
    const lines = ["첫줄", `Kc${A}Rd 둘째`, "셋째"];
    const text = lines.join("\n");
    let at = 0;
    const marks: Mark[] = lines.map((l, i) => {
      const m: Mark = [at, at + l.length, { line: i + 1 }];
      at += l.length + 1;
      return m;
    });
    const [out] = scrubFile([{ text, marks }], reg);
    expect(holds(out!.text, reg)).toBe(false);
    expect(out!.text).not.toContain("Kc");
    expect(out!.approximate).toBe(false);
    const got = out!.marks!.map(([a, b, d]) => [out!.text.slice(a, b), d]);
    expect(got).toEqual([
      ["첫줄", { line: 1 }],
      [`${KNOWN_PLACEHOLDER} 둘째`, { line: 2 }],
      ["셋째", { line: 3 }],
    ]);
  });
});

describe("a unit of no place, through every consumer (PR #346 r3: one reader, the existing no-location path)", () => {
  const NO_PLACE_LABEL = "위치 알 수 없음";
  /** The stored forms read as no place: the neutral `{}`, a kind alone (no position), anything malformed. */
  const forms = (kind: string) => [
    ["{}", "{}"],
    ["kind alone", JSON.stringify({ kind })],
    ["malformed", "not json"],
  ];

  async function consumers(name: string, body: string, kind: string, query: string, snippet: string) {
    const t = await filesApp();
    const id = await t.upload(name, Buffer.from(body));
    const msg = t.app.conversations!.append(t.conv.id, {
      role: "user",
      parts: [{ type: "text", text: "x" }],
    });
    t.app.files!.attach(t.conv.id, msg.id, [id]);
    const tools = new FileTools(t.app.files!, t.app.fileExtracts!, t.app.conversations!);
    const cites = new CitationStore(t.db);
    const scope = { userId: t.f.users.owner.id, conversationId: t.conv.id, runId: crypto.randomUUID() };
    const view = async () => {
      const r = await t.app.inject({ method: "GET", url: `/api/files/${id}/view`, headers: t.headers });
      expect(r.statusCode, r.body).toBe(200);
      const parsed = FileViewResponse.safeParse(r.json());
      expect(parsed.success, JSON.stringify(parsed.error?.issues ?? [])).toBe(true);
      return parsed.success ? parsed.data.items : [];
    };
    const read = async () => {
      const r = await tools.read(scope, { fileId: id });
      expect(r.ok).toBe(true);
      return (
        r as { output: { items: { locator: Record<string, unknown>; label: string }[]; content: string } }
      ).output;
    };
    const search = async () => {
      const r = await tools.search(scope, { query });
      expect(r.ok).toBe(true);
      return (r as { output: { hits: { locator: unknown; label: unknown }[]; content: string } }).output;
    };
    const cite = async () => {
      const file = tools.fileFor(scope, id)!;
      const found = await tools.check(file, snippet, undefined);
      const r = cites.citeFile(
        { ...scope, runId: crypto.randomUUID() },
        { fileId: id, snippet },
        () => found,
      );
      const stored = (
        t.db.$client
          .prepare(
            "select locator from citations where id = (select id from citations order by rowid desc limit 1)",
          )
          .get() as {
          locator: string | null;
        }
      ).locator;
      return { found, r, stored };
    };
    /** Stores this locator for every unit, and makes the read cache read again (as a re-mask does). */
    const store = (locator: string) => {
      t.db.$client.prepare("update file_segments set locator = ? where file_id = ?").run(locator, id);
      t.db.$client.prepare("update file_extracts set updated_at = updated_at + 1 where file_id = ?").run(id);
    };
    const none = { fileId: id, fileRevision: expect.any(String), kind };
    return { id, view, read, search, cite, store, none };
  }

  it("TXT: with its place, lines; with none of the three forms, no line anywhere — viewer, file_read, file_search, citations", async () => {
    const c = await consumers(
      "memo.txt",
      "첫 줄이에요 그대로\n둘째 줄의 구절이에요 확인\n",
      "line",
      "둘째",
      "둘째 줄의 구절이에요 확인",
    );
    // Its place: lines (what no place must not give back from the marks).
    expect((await c.read()).content).toContain("2번째 줄");
    expect((await c.search()).hits[0]!.locator).toMatchObject({ kind: "line", line: 2 });
    expect((await c.cite()).found).toMatchObject({ status: "verified", locator: { kind: "line", line: 2 } });
    for (const [name, locator] of forms("line")) {
      c.store(locator!);
      for (const it of await c.view()) {
        expect(it.locator, name).toEqual(c.none);
        expect([it.marks, it.approximate], name).toEqual([[], true]);
      }
      const read = await c.read();
      expect(
        read.items.map((x) => [x.locator, x.label]),
        name,
      ).toEqual([[c.none, NO_PLACE_LABEL]]);
      expect(read.content, name).not.toContain("번째 줄");
      expect(read.content, name).toContain(`[${NO_PLACE_LABEL}]`);
      const search = await c.search();
      expect(
        search.hits.map((h) => [h.locator, h.label]),
        name,
      ).toEqual([[null, null]]);
      expect(search.content, name).toContain(NO_PLACE_LABEL);
      const cited = await c.cite();
      expect([cited.found.status, cited.found.locator], name).toEqual(["verified", null]);
      expect(cited.stored, name).toBeNull();
    }
  });

  it("a real CSV: with its place, rows; with none of the three forms, no row anywhere — and of its own kind (cell_range)", async () => {
    const c = await consumers(
      "table.csv",
      "이름,점수\n민준의 점수표 메모,92\n",
      "cell_range",
      "민준의",
      "민준의 점수표 메모",
    );
    expect((await c.read()).items.map((x) => x.locator)).toEqual([
      expect.objectContaining({ kind: "cell_range", row: 1 }),
      expect.objectContaining({ kind: "cell_range", row: 2 }),
    ]);
    expect((await c.search()).hits[0]!.locator).toMatchObject({ kind: "cell_range", row: 2 });
    for (const [name, locator] of forms("cell_range")) {
      c.store(locator!);
      for (const it of await c.view()) {
        expect(it.locator, name).toEqual(c.none);
        expect([it.marks, it.approximate], name).toEqual([[], true]);
      }
      const read = await c.read();
      expect(
        read.items.map((x) => [x.locator, x.label]),
        name,
      ).toEqual([
        [c.none, NO_PLACE_LABEL],
        [c.none, NO_PLACE_LABEL],
      ]);
      expect(read.content, name).not.toMatch(/\d행|⟦/);
      const search = await c.search();
      expect(
        search.hits.map((h) => [h.locator, h.label]),
        name,
      ).toEqual([[null, null]]);
      const cited = await c.cite();
      expect([cited.found.status, cited.found.locator], name).toEqual(["verified", null]);
      expect(cited.stored, name).toBeNull();
    }
  });
});

describe("the extracts' read cache follows a re-mask (PR #346 r3)", () => {
  it("units read just before the re-mask are read again after it — never the locator it replaced", async () => {
    const t = await filesApp({ rescrub: { delayMs: 300 } });
    const id = await t.upload("memo.txt", Buffer.from("첫 줄이에요\n둘째 줄이에요\n"));
    const [whole] = t.locators(id) as [string];
    // Only the locator's structure holds it: the re-mask replaces it with no place.
    register(whole.slice(whole.indexOf('"kind":"line"') + '"kind":"line"'.length));
    // Read now, the registration counted in the cache's stamp, before the re-mask has run.
    expect(t.app.fileExtracts!.segments(id).map((x) => x.locator)).toEqual([whole]);
    await t.app.storedRescrub!.idle();
    expect(t.locators(id)).toEqual(["{}"]);
    expect(t.app.fileExtracts!.segments(id).map((x) => x.locator)).toEqual(["{}"]);
  });
});

describe("run events a re-mask cannot keep are left out — the page's own reducer replays the rest in order (PR #346 r3)", () => {
  it("a notice after a tool's call and result, its code holding a value: gone, the answer's text still after the tool", async () => {
    const ID = "SYNID297ev";
    const events: StreamEvent[] = [
      { type: "tool_start", messageId: "m1", callId: "c1", name: "web_search", input: { q: "검색" } },
      { type: "tool_end", messageId: "m1", callId: "c1", output: { ok: true } },
      { type: "notice", level: "info", code: `notice-${ID}`, message: "안내" },
      { type: "delta", messageId: "m1", partIndex: 2, text: "끝" },
    ];
    const db = createTestDb();
    db.$client.pragma("foreign_keys = OFF");
    const add = db.$client.prepare(
      "insert into run_events (run_id, seq, data, created_at) values ('run1', ?, ?, 0)",
    );
    events.forEach((e, i) => add.run(i, JSON.stringify(e)));
    db.$client.pragma("foreign_keys = ON");
    register(ID);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db, logger: false });
    apps.push(app);
    await app.storedRescrub!.idle();
    const stored = (
      db.$client.prepare("select data from run_events order by seq").all() as { data: string }[]
    ).map((r) => JSON.parse(r.data) as StreamEvent);
    expect(stored).toEqual([events[0], events[1], events[3]]);
    const replay = stored.reduce(applyEvent, emptyLive("run1", "m1"));
    expect(replay.parts.map((p) => p.type)).toEqual(["tool_call", "tool_result", "text"]);
    // The same as the stream without that event.
    expect(replay.parts).toEqual(
      [events[0]!, events[1]!, events[3]!].reduce(applyEvent, emptyLive("run1", "m1")).parts,
    );
  });
});

describe("a composition's timeline (C1, P1-8)", () => {
  it("stored masked by the real write, still a timeline", async () => {
    register(...VALUES);
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "c297-"));
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const db = createTestDb();
    const app = await buildApp(loadConfig({ NODE_ENV: "test", DATA_DIR: path.join(dir, "data") }), {
      db,
      logger: false,
    });
    apps.push(app);
    const f = await createFamily(app);
    const conv = app.conversations!.create(f.users.owner.id);
    const msg = app.conversations!.append(conv.id, { role: "assistant", parts: [] });
    const id = app.media!.compose.recordEnded({
      conversationId: conv.id,
      ownerId: f.users.owner.id,
      messageId: msg.id,
      timeline: {
        clips: [{ fileId: crypto.randomUUID(), durationSec: 2 }],
        subtitles: [{ startSec: 0, endSec: 1, text: RAWS }],
      },
    });
    const tl = (
      db.$client.prepare("select timeline_json as t from compose_jobs where id = ?").get(id) as {
        t: string;
      }
    ).t;
    expect(holds(tl)).toBe(false);
    expect(tl).toContain("뒷말");
    expect(ComposeTimeline.safeParse(JSON.parse(tl)).success).toBe(true);
  });
});

/** A FakeRuntime that runs `onStart` as a session opens — after the turn's text is built, before it is sent. */
class HookedRuntime extends FakeRuntime {
  onStart: (() => void) | undefined;
  override async start(ctx: StartContext) {
    this.onStart?.();
    return super.start(ctx);
  }
}

describe("what the model runtimes receive (C3, P1-6, P1-8)", () => {
  const T0 = Date.UTC(2026, 11, 12, 18, 0, 0);

  async function dreamingApp() {
    const received: string[] = [];
    const script: FakeScript = (input, mem) => {
      if (!input.text.startsWith(DREAMING_MARKER)) return defaultScript(input, mem);
      received.push(input.text);
      return [
        { text: JSON.stringify({ decisions: [] }) },
        { usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.0001 } },
      ];
    };
    const rt = new HookedRuntime({ script });
    const runtimes = new RuntimeRegistry();
    runtimes.register(rt);
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
      db: createTestDb(),
      logger: false,
      runtimes,
      runs: { flushMs: 0 },
      dreaming: { now: () => T0, maxSleepMs: 3_600_000, timeoutMs: 5000 },
      notifications: { now: () => T0 },
    });
    apps.push(app);
    await app.ready();
    const f = await createFamily(app);
    const d = app.dreaming!;
    const FAKE = { runtime: "claude-code" as const, connectionId: null, model: "fake-large" };
    d.store.setConfig({ enabled: true, tokenCap: 300_000, allowed: [FAKE] });
    d.store.setSettings(f.users.owner.id, {
      enabled: true,
      time: "03:00",
      runtime: FAKE.runtime,
      connectionId: null,
      model: FAKE.model,
    });
    const c = app.conversations!.create(f.users.owner.id, {}).id;
    const say = (text: string) => {
      app.conversations!.append(c, { role: "user", parts: [{ type: "text", text }] });
      app.conversations!.append(c, { role: "assistant", parts: [{ type: "text", text: "네" }] });
    };
    const run = async () =>
      (await d.runner.run({
        userId: f.users.owner.id,
        date: dreamingDate(T0),
        attempt: 1,
        trigger: "manual",
        idemKey: `t297:${crypto.randomUUID()}`,
      }))!;
    return { app, rt, received, say, run };
  }

  it("기억 정리: the request the runtime gets holds no form and no value a mask made", async () => {
    const t = await dreamingApp();
    t.say(`기억해 ${RAWS} ${CHAIN}`);
    register(...VALUES, A, B);
    const r = await t.run();
    // Ran (nothing to change): not refused.
    expect([r.status, r.code]).toEqual(["unchanged", null]);
    expect(t.received.length).toBe(1);
    expect(t.received[0]).toContain("뒷말");
    expect(holds(t.received[0]!)).toBe(false);
  });

  it("기억 정리: a value registered after the request was made, right before it goes (digits only): never sent — the existing failure", async () => {
    const t = await dreamingApp();
    t.say("내 번호는 98765432 이에요");
    t.rt.onStart = () => register("98765432");
    const r = await t.run();
    expect([r.status, r.code]).toEqual(["failed", "model_error"]);
    expect(t.received).toEqual([]);
  });

  async function step(text: () => string) {
    const received: string[] = [];
    const rt = new FakeRuntime({
      script: (input) => {
        received.push(input.text);
        return [{ text: "ok" }];
      },
    });
    const r = await runStep(
      {
        stepId: `research:j297:${crypto.randomUUID()}`,
        userId: "u297",
        conversationId: "c297",
        adapter: rt,
        connectionId: null,
        connectionVersion: null,
        model: "fake-large",
        effort: null,
        systemPrompt: "조사",
        text,
        tools: [],
        ms: 10_000,
        signal: new AbortController().signal,
      },
      { mcpTokens: new McpTokens(), clock: realClock },
    );
    return { r, received };
  }

  it("깊이 조사: the step's turn the runtime gets holds no form and no value a mask made", async () => {
    register(...VALUES, A, B);
    const { r, received } = await step(() =>
      notesBlock([{ id: "n1", claim: `주장 ${RAWS} ${CHAIN}`, quote: `인용 ${RAWS}` }]),
    );
    expect(r.ended).toBe("done");
    expect(received.length).toBe(1);
    expect(received[0]).toContain("뒷말");
    expect(holds(received[0]!)).toBe(false);
  });

  it("깊이 조사: a value registered while the turn is made, right before it goes (digits only): never sent", async () => {
    const { r, received } = await step(() => {
      register("98765432");
      return "노트: 번호 98765432 끝";
    });
    expect([r.ended, r.error]).toEqual(["failed", "runtime_error"]);
    expect(received).toEqual([]);
  });
});

describe("MCP results — success, error and hint (C3, P1-8)", () => {
  async function serve(run: McpHost["runTool"]) {
    const tool = { name: "t297", description: "test", input: { mode: z.string() } };
    const host: McpHost = {
      authenticate: (token) =>
        token === "tok297" ? { userId: "u297", conversationId: "c297", runId: "r297" } : undefined,
      userName: () => "엄마",
      skills: [],
      skillsFor: () => [],
      runSkill: async () => ({ ok: false, code: "skill_not_allowed" }),
      tools: [tool],
      toolsFor: () => [tool],
      ...(run ? { runTool: run } : {}),
      // As the server's own host (mcp/service.ts): an error's code never masked, one refused the one refusal.
      finalize: (v, isError) => toolResultFinal(v, { isError }),
      blocked: () => blockedResult(),
    };
    const server = await startMcpServer(host);
    closers.push(() => server.close());
    const client = new Client({ name: "t297", version: "0.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { Authorization: "Bearer tok297" } },
      }),
    );
    closers.push(() => client.close());
    return async (mode: string) =>
      (await client.callTool({ name: "t297", arguments: { mode } })) as {
        content: { text: string }[];
        isError?: boolean;
      };
  }

  it("each kind of result reaches the client masked (no value a mask made either); one that cannot be: the fixed error", async () => {
    register(...VALUES, A, B);
    const call = await serve(async (_name, input) => {
      if (input.mode === "ok") return { ok: true, output: { text: `${RAWS} ${CHAIN}`, n: 3 } };
      if (input.mode === "hint") return { ok: false, code: "skill_failed", hint: `${RAWS} ${CHAIN}` };
      if (input.mode === "across") return { ok: true, output: { a: "alpha", b: "omega297" } };
      return { ok: false, code: `실패 ${RAWS}` };
    });
    const ok = await call("ok");
    expect(ok.isError).toBeFalsy();
    expect(ok.content[0]!.text).toContain("뒷말");
    expect(holds(ok.content[0]!.text)).toBe(false);
    const hint = await call("hint");
    expect(hint.isError).toBe(true);
    expect(hint.content[0]!.text).toContain("skill_failed");
    expect(hint.content[0]!.text).toContain("뒷말");
    expect(holds(hint.content[0]!.text)).toBe(false);
    const err = await call("error");
    expect(err.isError).toBe(true);
    expect(holds(err.content[0]!.text)).toBe(false);
    register(ACROSS);
    const across = await call("across");
    expect(across.isError).toBe(true);
    expect(JSON.parse(across.content[0]!.text)).toEqual({ error: SECRET_BLOCKED });
  });
});

describe("the clean-up mark (C7, P1-8)", () => {
  it("set while the database files may still hold the old text, cleared once a checkpoint went through", async () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "m297-"));
    closers.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "agentlee.db");
    const db = openDb(file);
    runMigrations(db);
    const value = FORMS[1]![1];
    const sql = db.$client;
    sql
      .prepare("insert into users (id, email, name, role) values ('u', 'u@example.invalid', 'u', 'member')")
      .run();
    sql.prepare("insert into conversations (id, owner_id, title) values ('c', 'u', 't')").run();
    sql
      .prepare(
        "insert into messages (id, conversation_id, seq, role, parts, search_text, status, revision, active, created_at) values ('m','c',1,'assistant',?,'','complete',1,1,0)",
      )
      .run(JSON.stringify([{ type: "text", text: `앞 ${FORMS[1]![2]} 뒤` }]));
    sql.pragma("wal_checkpoint(TRUNCATE)");
    const reader = new Database(file, { timeout: 0 });
    reader.exec("BEGIN");
    reader.prepare("select * from messages").get();
    const filesHold = () =>
      [file, `${file}-wal`, `${file}-shm`].some(
        (f) => fs.existsSync(f) && fs.readFileSync(f).includes(Buffer.from(value)),
      );
    const mark = () => sql.prepare("select value from settings where key = ?").get(CLEANUP_PENDING_KEY);
    const reg = new KnownSecrets();
    const scrub = new StoredRescrub(db, { registry: reg, delayMs: 1, retryMs: 20, maxRetryMs: 40 });
    try {
      expect(mark()).toBeUndefined();
      reg.add(value);
      // The row is masked, but a reader holds the checkpoint back: the mark stays.
      await vi.waitFor(() => expect(scrub.failed()).toBeGreaterThan(0), { timeout: 10_000 });
      const parts = (sql.prepare("select parts from messages where id = 'm'").get() as { parts: string })
        .parts;
      expect(holds(parts, reg)).toBe(false);
      expect(mark()).toEqual({ value: "1" });
      reader.exec("ROLLBACK");
      reader.close();
      await scrub.idle();
      expect(mark()).toBeUndefined();
      expect(filesHold()).toBe(false);
    } finally {
      if (reader.open) reader.close();
      scrub.close();
      await scrub.idle();
      db.$client.close();
    }
  });
});

describe("nothing to mask: what is stored and sent is byte for byte as before (C8)", () => {
  /** Registered, and in nothing written here. */
  const UNRELATED = "UNRELATED297zz";

  it("every structured column's text is the plain serialization of what was written", async () => {
    register(UNRELATED);
    const { app, db, f } = await runApp(() => []);
    const conv = app.conversations!.create(f.users.owner.id);
    const sql = db.$client;
    const parts = MessagePart.array().parse([
      { type: "text", text: `글 ${RAWS} 끝` },
      { type: "tool_call", id: "c1", name: "web_search", input: { q: "검색어\n둘째" } },
      { type: "tool_result", callId: "c1", output: { items: [{ n: 12345678, t: "\u0001" }] } },
      { type: "file_ref", fileId: "f-1", name: "보고서.pdf" },
    ]);
    const msg = app.conversations!.append(conv.id, { role: "assistant", parts });
    expect(
      (sql.prepare("select parts from messages where id = ?").get(msg.id) as { parts: string }).parts,
    ).toBe(JSON.stringify(parts));
    app.conversations!.updateMessage(msg.id, { parts: [...parts, { type: "text", text: "더" }] });
    expect(
      (sql.prepare("select parts from messages where id = ?").get(msg.id) as { parts: string }).parts,
    ).toBe(JSON.stringify([...parts, { type: "text", text: "더" }]));
    for (const e of [
      { type: "delta", messageId: "m-1", partIndex: 0, text: RAWS },
      { type: "tool_end", messageId: "m-1", callId: "c1", output: { a: [1, "\\"] } },
      { type: "done", messageId: "m-1", status: "complete" },
    ]) {
      const r = storedJson(e, { column: "run_events.data", tail: false });
      expect(r.ok && r.value).toBe(e); // the same object: written as JSON.stringify writes it
    }
    const store = new ResearchStore(db);
    const job = store.create({
      conversationId: conv.id,
      ownerId: f.users.owner.id,
      messageId: msg.id,
      question: "질문",
      fileIds: [],
      backend: "claude-code",
    });
    store.update(job.id, { plan: PLAN, state: STATE() });
    const row = sql.prepare("select plan, state from research_jobs where id = ?").get(job.id) as {
      plan: string;
      state: string;
    };
    expect([row.plan, row.state]).toEqual([JSON.stringify(PLAN), JSON.stringify(STATE())]);
    const timeline = {
      clips: [{ fileId: "f-1", durationSec: 2 }],
      subtitles: [{ startSec: 0, endSec: 1, text: RAWS }],
    };
    const jobId = app.media!.compose.recordEnded({
      conversationId: conv.id,
      ownerId: f.users.owner.id,
      messageId: msg.id,
      timeline,
    });
    expect(
      (sql.prepare("select timeline_json as t from compose_jobs where id = ?").get(jobId) as { t: string }).t,
    ).toBe(JSON.stringify(timeline));
    const locator = {
      fileId: "file-1",
      fileRevision: "d".repeat(64),
      kind: "cell_range" as const,
      sheet: `표 ${FORMS[1]![2]}`,
      range: "B2",
      sheetNo: 2,
    };
    const scope = { userId: f.users.owner.id, conversationId: conv.id, runId: crypto.randomUUID() };
    new CitationStore(db).citeFile(
      scope,
      { fileId: "file-1", snippet: "파일의 구절이에요 그대로 인용" },
      () => ({
        status: "verified",
        quote: "파일의 구절이에요 그대로 인용",
        locator,
      }),
    );
    expect(
      (sql.prepare("select locator from citations where file_id = 'file-1'").get() as { locator: string })
        .locator,
    ).toBe(JSON.stringify(locator));
  });

  it("an extracted file's locators: the same bytes with and without a value registered", async () => {
    const t = await filesApp();
    const book = xlsxOf([[`표 ${FORMS[1]![2]}`, ["가", "나"]]]);
    const before = t.locators(await t.upload("a.xlsx", book));
    register(UNRELATED);
    const after = t.locators(await t.upload("b.xlsx", book));
    expect(after.length).toBeGreaterThan(0);
    expect(after).toEqual(before);
  });

  it("Codex's JSON-RPC lines: the same bytes with and without a value registered", async () => {
    const lines = async () => {
      const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-297-"));
      closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
      const log = newLog();
      const model = CODEX_MODELS[0]!.id;
      const a = new CodexAdapter({
        connection: () => ({
          id: "c1",
          dir: path.join(root, "conn"),
          auth: { kind: "api_key", apiKey: "sk-proj-C8" + "y".repeat(30) },
        }),
        spawn: replaySpawn({ [RAWS]: [cx.delta("ok"), cx.completed("completed")] }, log),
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
      for await (const e of s.turn({ text: RAWS, model }).events) void e;
      expect(log.errors).toEqual([]);
      // The replay's own thread ids count up across runs: the one difference that is not ours.
      return log.lines.map((l) =>
        l
          .split(root)
          .join("<root>")
          .replace(/"threadId":"[^"]*"/g, '"threadId":"<thread>"'),
      );
    };
    const before = await lines();
    register(UNRELATED);
    const after = await lines();
    expect(after.length).toBeGreaterThan(2);
    expect(after).toEqual(before);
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

describe("one replacement per column: a new write and the re-mask store the same (PR #346 r5 — the sweep, list (나))", () => {
  it("each JSON column's real write, before and after a value only its structure holds is registered: the re-mask of the first equals the second as written — the column's replacement, or the new write refused where the spec says", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({ script: () => [{ text: "앞297e" }] }));
    const t = await filesApp({ runtimes, runs: { flushMs: 0 } });
    const sql = t.db.$client;
    const owner = t.f.users.owner.id;
    const one = <T>(q: string, ...params: unknown[]) => sql.prepare(q).get(...params) as T;

    // messages.parts — ConversationStore.append: two text parts, a value across them.
    const parts: MessagePart[] = [
      { type: "text", text: "앞말297p" },
      { type: "text", text: "뒷말297p" },
    ];
    const partsOf = (id: string) =>
      one<{ parts: string }>("select parts from messages where id = ?", id).parts;
    const m1 = t.app.conversations!.append(t.conv.id, { role: "assistant", parts });
    expect(partsOf(m1.id)).toBe(JSON.stringify(parts));

    // run_events.data — RunManager.emit: a real run's delta.
    const runConv = t.app.conversations!.create(owner);
    const runOnce = async () => {
      const res = await t.app.inject({
        method: "POST",
        url: `/api/conversations/${runConv.id}/messages`,
        headers: { ...t.headers, "content-type": "application/json" },
        payload: { text: "질문" },
      });
      expect(res.statusCode, res.body).toBe(201);
      const id = res.json<{ run: Run }>().run.id;
      await vi.waitFor(() => expect(t.app.runs!.get(id)?.endedAt).toBeTruthy(), { timeout: 10_000 });
      return id;
    };
    const events = (runId: string) =>
      (
        sql.prepare("select data from run_events where run_id = ? order by seq").all(runId) as {
          data: string;
        }[]
      ).map((r) => r.data);
    const run1 = await runOnce();
    const ev = events(run1).find((d) => d.includes("앞297e"))!;
    // Its part index, the words' key and their start: only the event's structure holds it.
    const R_EVENT = ev.slice(ev.indexOf('"partIndex"'), ev.indexOf("앞297e") + "앞297e".length);
    expect(R_EVENT).toBe('"partIndex":0,"text":"앞297e');

    // citations.locator — CitationStore.citeFile (and forgetCitedTextHashes, below).
    const REV = "c".repeat(64);
    const cites = new CitationStore(t.db);
    const scope = { userId: owner, conversationId: t.conv.id, runId: run1 };
    const place = { fileId: "file-297c", fileRevision: REV, kind: "page" as const, page: 297 };
    const locatorOf = (snippet: string) =>
      one<{ locator: string | null }>("select locator from citations where snippet = ?", snippet).locator;
    const cite = (snippet: string) => {
      cites.citeFile(scope, { fileId: "file-297c", snippet }, () => ({
        status: "verified" as const,
        quote: snippet,
        locator: place,
      }));
      return locatorOf(snippet);
    };
    expect(cite("첫째 구절 297")).toBe(JSON.stringify(place));

    // file_segments.locator — FileExtracts.store: a real XLSX of two sheets.
    const book = xlsxOf([
      ["표가", ["가", "나"]],
      ["표나", ["다", "라"]],
    ]);
    const f1 = await t.upload("book1.xlsx", book);
    const before = t.locators(f1);
    expect(before.map((l) => (JSON.parse(l) as { sheetNo?: number }).sheetNo)).toEqual([1, 2]);
    // The end of the field before the sheet's name, its key and the name's first character: no field holds it, and a
    // locator without its sheet would not (what a new extraction kept before PR #346 r5).
    const at = before[0]!.indexOf('"sheet":"');
    const R_LOCATOR = before[0]!.slice(at - 2, at + '"sheet":"'.length + 1);
    for (const l of before) expect(l).toContain(R_LOCATOR);

    // research_jobs.plan / state — ResearchStore.update.
    const store = new ResearchStore(t.db);
    const card = t.app.conversations!.append(t.conv.id, { role: "assistant", parts: [] });
    const job = store.create({
      conversationId: t.conv.id,
      ownerId: owner,
      messageId: card.id,
      question: "질문",
      fileIds: [],
      backend: "claude-code",
    });
    store.update(job.id, { plan: PLAN, state: STATE() });

    // compose_jobs.timeline_json — ComposeJobs.recordEnded.
    const timeline = {
      clips: [{ fileId: crypto.randomUUID(), durationSec: 2 }],
      subtitles: [{ startSec: 0, endSec: 1, text: "자막" }],
    };
    const ended = () =>
      t.app.media!.compose.recordEnded({
        conversationId: t.conv.id,
        ownerId: owner,
        messageId: card.id,
        timeline,
      });
    const composed = ended();

    // finance_results.evidence — no write since #185: a row an older release left.
    sql
      .prepare(
        "insert into finance_results (message_id, conversation_id, run_id, evidence) values (?, ?, 'run-297f', ?)",
      )
      .run(card.id, t.conv.id, JSON.stringify({ a: "alpha", b: "omega297f" }));

    register(
      '앞말297p"},{"type":"text","text":"뒷말297p', // across the two parts
      R_EVENT,
      '"page":297}', // a citation's place number and the closing brace
      R_LOCATOR,
      "estimateMinutes", // a key of the plan
      "timedOut", // a key of the checkpoint
      "durationSec", // a key of the timeline
      '","b":"omega297f', // across the evidence's fields
    );
    await t.app.storedRescrub!.idle();
    expect(t.app.storedRescrub!.failed()).toBe(0);

    // messages.parts: each part the value touches, one masked text part — the stored message and a new one alike.
    const masked = JSON.stringify([
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "text", text: KNOWN_PLACEHOLDER },
    ]);
    expect(partsOf(m1.id)).toBe(masked);
    expect(partsOf(t.app.conversations!.append(t.conv.id, { role: "assistant", parts }).id)).toBe(masked);

    // run_events.data: no replacement — left out, the stored delta and a new run's alike (each run's end kept).
    expect(events(run1).filter((d) => d.includes("앞297e"))).toEqual([]);
    const run2 = await runOnce();
    expect(events(run2).filter((d) => d.includes("앞297e"))).toEqual([]);
    for (const id of [run1, run2]) expect(events(id).some((d) => d.includes('"type":"done"'))).toBe(true);

    // citations.locator: no place — the stored one, a new citation and a check hash dropped alike.
    expect(locatorOf("첫째 구절 297")).toBe(replacementOf("citations.locator"));
    expect(cite("둘째 구절 297")).toBe(replacementOf("citations.locator"));
    sql.pragma("foreign_keys = OFF");
    sql
      .prepare(
        `insert into citations (id, run_id, conversation_id, user_id, n, source_id, status, snippet, snippet_key, quote,
           file_id, locator, unit_hash, complete) values ('cit-297h', ?, ?, ?, 9, null, 'verified', '셋째 구절 297', 'k297h',
           null, 'file-297c', ?, null, 1)`,
      )
      .run(run1, t.conv.id, owner, JSON.stringify({ ...place, textHash: "d".repeat(64) }));
    sql.pragma("foreign_keys = ON");
    forgetCitedTextHashes(sql, "file-297c");
    expect(locatorOf("셋째 구절 297")).toBe(replacementOf("citations.locator"));

    // file_segments.locator: no place (`{}`) — the stored units and a new extraction of the same book alike, never a
    // sheet's number and range without its name.
    expect(t.locators(f1)).toEqual(before.map(() => replacementOf("file_segments.locator")));
    const f2 = await t.upload("book2.xlsx", book);
    expect(t.locators(f2)).toEqual(t.locators(f1));

    // research_jobs.plan / state: the stored ones their replacement; a new write refused (spec C6 — it would keep
    // nothing of what it was).
    const row = store.get(job.id)!;
    expect([row.plan, row.state]).toEqual([
      replacementOf("research_jobs.plan"),
      replacementOf("research_jobs.state"),
    ]);
    expect(() => store.update(job.id, { plan: PLAN })).toThrow(SecretBlocked);
    expect(() => store.update(job.id, { state: STATE() })).toThrow(SecretBlocked);

    // compose_jobs.timeline_json: likewise.
    expect(one<{ t: string }>("select timeline_json as t from compose_jobs where id = ?", composed).t).toBe(
      replacementOf("compose_jobs.timeline_json"),
    );
    expect(ended).toThrow(SecretBlocked);

    // finance_results.evidence: its replacement.
    expect(
      one<{ e: string }>("select evidence as e from finance_results where message_id = ?", card.id).e,
    ).toBe(replacementOf("finance_results.evidence"));

    // Every JSON column is compared: meeting_pieces.segments in meetings-serialized.test.ts, the fork's copy of a
    // citation in shares.test.ts. Each but the run events has its replacement in the one table.
    expect(
      [
        "messages.parts",
        "run_events.data",
        "citations.locator",
        "file_segments.locator",
        "research_jobs.plan",
        "research_jobs.state",
        "compose_jobs.timeline_json",
        "finance_results.evidence",
        "meeting_pieces.segments",
      ].sort(),
    ).toEqual(Object.keys(FINAL_JSON_COLUMNS).sort());
    expect([...REPLACED_COLUMNS, "run_events.data"].sort()).toEqual(Object.keys(FINAL_JSON_COLUMNS).sort());
  });
});

describe("every fixed body through one rule: never masked again, its empty form when it holds a value (PR #346 r5 — the sweep, list (가))", () => {
  it("HTTP (the hook's refusal, an error answer's code, the research start), MCP (a refused result, an error result's code, the endpoint's own refusal), Codex's fixed answer and an SSE end frame", async () => {
    // HTTP: the response hook over a JSON answer, a fixed error answer and an error answer with body text.
    const http = Fastify();
    registerResponseScrub(http);
    http.get("/across", async (_req, reply) => reply.send({ a: "alpha", b: "omega297" }));
    http.get("/missing", async (_req, reply) => reply.code(404).send({ error: "nf297code" }));
    http.get("/bad", async (_req, reply) =>
      reply.code(400).send({ error: "bad297code", detail: "설명 SYN297zz" }),
    );
    await http.ready();
    closers.push(() => http.close());
    const get = async (url: string) => {
      const r = await http.inject({ method: "GET", url });
      return [r.statusCode, r.body];
    };

    // The research start (its card a known value cannot be taken out of).
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({}));
    const t = await filesApp({ runtimes, runs: { flushMs: 0 } });
    const research = async () => {
      const r = await t.app.inject({
        method: "POST",
        url: `/api/conversations/${t.conv.id}/research`,
        headers: { ...t.headers, "content-type": "application/json" },
        payload: { text: "조사해 줘" },
      });
      return [r.statusCode, r.body];
    };

    // MCP: the server's own host (McpService) — `echo_time` with the user's name, and a token with no call left.
    const tokens = new McpTokens();
    const svc = new McpService(
      tokens,
      { byId: () => ({ id: "u-297", name: "엄마297", active: true }) as never },
      { now: () => new Date("2026-12-13T03:04:05Z"), timeZone: "Asia/Seoul" },
    );
    closers.push(() => svc.close());
    const { url } = await svc.endpoint();
    const caller = async (token: string) => {
      const client = new Client({ name: "t297", version: "0.0.0" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      closers.push(() => client.close());
      return async () => {
        const r = (await client.callTool({ name: "echo_time", arguments: {} })) as {
          content: { text: string }[];
          isError?: boolean;
        };
        return [r.isError ?? false, r.content[0]!.text];
      };
    };
    const echo = await caller(tokens.issue({ userId: "u-297", conversationId: "c-297", runId: "r-297a" }));
    const spent = await caller(
      tokens.issue({ userId: "u-297", conversationId: "c-297", runId: "r-297b" }, undefined, { maxCalls: 0 }),
    );
    const noToken = async () => {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return [r.status, await r.text()];
    };

    // Codex: our answer to a request of app-server we do not take.
    const codex = async () => {
      const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-297-"));
      closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
      const log = newLog();
      const model = CODEX_MODELS[0]!.id;
      const a = new CodexAdapter({
        connection: () => ({
          id: "c1",
          dir: path.join(root, "conn"),
          auth: { kind: "api_key", apiKey: "sk-proj-T297KEY" + "x".repeat(30) },
        }),
        spawn: replaySpawn({ x: { ...cx.answer("a b c d e f g h"), interruptAt: 9 } }, log, {
          serverRequestAt: { prompt: "x", method: "item/commandExecution/requestApproval" },
        }),
        bundledCatalog: async () => ({
          models: CODEX_MODELS.map((m) => ({ slug: m.id, base_instructions: "You are Codex." })),
        }),
        executable: "/nonexistent/codex",
      });
      const s = await a.start({
        conversationId: "c-297",
        userId: "u-mom",
        history: [],
        systemPrompt: "지침",
        model,
        tools: [],
        mcp: { url: "http://127.0.0.1:45678/mcp", token: "run-token-297" },
      } as unknown as StartContext);
      let code: unknown;
      try {
        for await (const e of s.turn({ text: "x", model }).events) void e;
      } catch (e) {
        code = (e as { code?: unknown }).code;
      }
      expect(code).toBe("runtime_policy");
      return log.answers.filter((x) => x.id === 9999);
    };

    // Nothing registered: each as it is.
    expect(await get("/across")).toEqual([200, '{"a":"alpha","b":"omega297"}']);
    expect(await get("/missing")).toEqual([404, '{"error":"nf297code"}']);
    expect(await echo()).toEqual([false, expect.stringContaining("엄마297")]);
    expect(await spent()).toEqual([true, '{"error":"not_allowed"}']);
    expect(await noToken()).toEqual([401, '{"error":"unauthorized"}']);
    expect(await codex()).toEqual([
      { id: 9999, error: { code: -32601, message: "not supported by Agent Lee" } },
    ]);
    expect(sseFrame("end", {})).toBe("event: end\ndata: {}\n\n");

    // Values only a payload's structure holds, and the fixed codes themselves: the refusal, the fixed body — a code is
    // never masked (a masked one would be no fixed code); a fixed body holding one, its empty form.
    register(
      ACROSS,
      "nf297code",
      "SYN297zz",
      '[{"type":"research","jobId":"',
      '"userName":"엄마297',
      "not_allowed",
      "unauthorized",
      "not supported by Agent Lee",
      "event: end",
    );
    const FIXED = JSON.stringify({ error: SECRET_BLOCKED });
    expect(await get("/across")).toEqual([500, FIXED]);
    expect(await get("/missing")).toEqual([500, FIXED]);
    // An error answer's body text is masked as any; its code stays as it was.
    expect(await get("/bad")).toEqual([
      400,
      JSON.stringify({ error: "bad297code", detail: `설명 ${KNOWN_PLACEHOLDER}` }),
    ]);
    expect(await research()).toEqual([500, FIXED]);
    expect(await echo()).toEqual([true, FIXED]);
    expect(await spent()).toEqual([true, FIXED]);
    expect(await noToken()).toEqual([401, ""]);
    expect(await codex()).toEqual([]); // not written
    expect(sseFrame("end", {})).toBeUndefined(); // no frame: the stream ends

    // The fixed body itself registered: its empty form everywhere — never `{"error":"[숨김]"}`.
    register(SECRET_BLOCKED);
    expect(await get("/across")).toEqual([500, ""]);
    expect(await get("/missing")).toEqual([500, ""]);
    expect(await research()).toEqual([500, ""]);
    expect(await echo()).toEqual([true, "{}"]);
    expect(await spent()).toEqual([true, "{}"]);
    expect(t.db.$client.prepare("select count(*) as n from research_jobs").get()).toEqual({ n: 0 });
  });
});

describe("the true output boundary: the bytes that leave the process or are stored (PR #346 r6)", () => {
  it("① the log as written: a fixed field that is a registered value left out of its record, and a value across two records — the records kept", async () => {
    const stream = new PassThrough();
    let out = "";
    stream.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const http = Fastify({ logger: loggerOptions(stream) });
    registerResponseScrub(http);
    http.get("/missing", async (_req, reply) => reply.code(404).send({ error: "nf297log" }));
    await http.ready();
    closers.push(() => http.close());
    expect((await http.inject({ method: "GET", url: "/missing" })).statusCode).toBe(404);
    await vi.waitFor(() => expect(out).toContain("request completed"));
    expect(out.split("\n").some((l) => l.endsWith('"msg":"incoming request"}'))).toBe(true);
    out = "";
    // The route's code and the fixed refusal code (an allowed field), and a value only the end of one record and the
    // start of the next hold.
    const across = '"msg":"incoming request"}\n{"level":40';
    register("nf297log", SECRET_BLOCKED, across);
    const r = await http.inject({ method: "GET", url: "/missing" });
    expect([r.statusCode, r.body]).toEqual([500, ""]);
    await vi.waitFor(() => expect(out).toContain("request completed"));
    expect(holds(out)).toBe(false);
    // The refusal is still logged — its fixed code left out.
    const blocked = out.split("\n").find((l) => l.includes('"msg":"secrets.payload_blocked"'));
    expect(blocked).toBeDefined();
    expect(blocked).not.toContain("errorCode");
  });

  it("② an answer Fastify makes before routing: through the response hook's own check — its code never masked", async () => {
    const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db: createTestDb(), logger: false });
    apps.push(app);
    const bad = async () => {
      const r = await app.inject({ method: "GET", url: "/api/x/%ZZ" });
      return [r.statusCode, r.body];
    };
    expect(await bad()).toEqual([400, '{"error":"invalid_request"}']);
    register("invalid_request");
    expect(await bad()).toEqual([500, JSON.stringify({ error: SECRET_BLOCKED })]);
    register(SECRET_BLOCKED);
    expect(await bad()).toEqual([500, ""]);
  });

  it("③ an SSE response's bytes: the opening comment and each frame checked with what was written right before them", async () => {
    const http = Fastify();
    http.get("/sse", (_req, reply) => {
      const s = openSse(reply, { heartbeatMs: 60_000 });
      s.send("x", { a: 1 }, 1);
      s.close();
    });
    await http.ready();
    closers.push(() => http.close());
    const body = async () => (await http.inject({ method: "GET", url: "/sse" })).body;
    expect(await body()).toBe(': open\n\nid: 1\nevent: x\ndata: {"a":1}\n\n');
    // The opening comment itself a registered value: not written (a fixed text, never masked); the frame goes.
    register(": open\n\n");
    expect(await body()).toBe('id: 1\nevent: x\ndata: {"a":1}\n\n');
    knownSecrets.remove(registered.pop());
    // A value across the comment's end and the frame's start: the frame is not written — the stream ends.
    register("\n\nid: 1\nevent");
    expect(await body()).toBe(": open\n\n");
  });

  it("④⑤ Codex's stdin as written: a line with its terminator, and our fixed notification never masked", async () => {
    const codex = async () => {
      const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "codex-297-"));
      closers.push(() => fs.rmSync(root, { recursive: true, force: true }));
      const log = newLog();
      const model = CODEX_MODELS[0]!.id;
      const a = new CodexAdapter({
        connection: () => ({
          id: "c1",
          dir: path.join(root, "conn"),
          auth: { kind: "api_key", apiKey: "sk-proj-T297KEY" + "x".repeat(30) },
        }),
        spawn: replaySpawn({ x: { ...cx.answer("a b c d e f g h"), interruptAt: 9 } }, log, {
          serverRequestAt: { prompt: "x", method: "item/commandExecution/requestApproval" },
        }),
        bundledCatalog: async () => ({
          models: CODEX_MODELS.map((m) => ({ slug: m.id, base_instructions: "You are Codex." })),
        }),
        executable: "/nonexistent/codex",
      });
      let code: unknown;
      try {
        const s = await a.start({
          conversationId: "c-297",
          userId: "u-mom",
          history: [],
          systemPrompt: "지침",
          model,
          tools: [],
          mcp: { url: "http://127.0.0.1:45678/mcp", token: "run-token-297" },
        } as unknown as StartContext);
        for await (const e of s.turn({ text: "x", model }).events) void e;
      } catch (e) {
        code = (e as { code?: unknown }).code;
      }
      // The bytes app-server's stdin got: each line and its terminator, one after the other.
      return { code, stdin: log.lines.map((l) => `${l}\n`).join(""), answers: log.answers };
    };
    const before = await codex();
    expect(before.code).toBe("runtime_policy");
    expect(before.answers.filter((x) => x.id === 9999)).toHaveLength(1);
    // ④ The fixed answer's end and the line's terminator: no field and no line alone holds it.
    register('Agent Lee"}}\n');
    const after = await codex();
    expect(after.code).toBe("runtime_policy");
    expect(after.answers.filter((x) => x.id === 9999)).toEqual([]);
    expect(holds(after.stdin)).toBe(false);
    // ⑤ Our fixed notification's name: never sent masked — the session cannot open (runtime_error).
    register("initialized");
    const refused = await codex();
    expect(refused.code).toBe("runtime_error");
    expect(holds(refused.stdin)).toBe(false);
    expect(refused.stdin).not.toContain(KNOWN_PLACEHOLDER);
  });

  it("⑥ a header at the masking cap: its replacement checked too — the header left out when even that is a known value", async () => {
    const http = Fastify();
    registerResponseScrub(http);
    http.get("/go", async (_req, reply) => reply.redirect("/next?k=SYN297loc", 303));
    await http.ready();
    closers.push(() => http.close());
    const go = async () => (await http.inject({ method: "GET", url: "/go" })).headers.location;
    expect(await go()).toBe("/next?k=SYN297loc");
    register("SYN297loc");
    expect(await go()).toBe(`/next?k=${encodeURIComponent(KNOWN_PLACEHOLDER)}`);
    register(encodeURIComponent(KNOWN_PLACEHOLDER));
    expect(await go()).toBeUndefined();
  });

  it("⑦ search text and an automatic title as SQLite stores them (a lone surrogate as U+FFFD): checked in that form", () => {
    const db = createTestDb();
    const users = new UserStore(db, new AppEvents());
    const mom = users.create({ email: "m297s@example.com", name: "엄마", role: "member", passwordHash: "x" });
    const store = new ConversationStore(db);
    const conv = store.create(mom.id);
    register("�SYN297sq");
    // Holds the value only once its lone surrogate is written as U+FFFD.
    const text = "앞 \uD800SYN297sq 뒤";
    expect(holds(text)).toBe(false);
    store.append(conv.id, { role: "user", parts: [{ type: "text", text }] });
    const row = db.$client
      .prepare(
        "select m.search_text as s, c.title as t from messages m join conversations c on c.id = m.conversation_id where c.id = ?",
      )
      .get(conv.id) as { s: string; t: string };
    for (const v of [row.s, row.t]) {
      expect(holds(v)).toBe(false);
      expect(v).toContain(KNOWN_PLACEHOLDER);
    }
  });

  it("⑧ an artifact version as stored, after its kind's check: the fixed unreadable text itself a known value — never stored (a new version refused, a stored one left and counted)", async () => {
    const t = await filesApp();
    const scope = { userId: t.f.users.owner.id, conversationId: t.conv.id, runId: "r297" };
    const chart = {
      chart: {
        type: "candle",
        labels: ["d"],
        series: [{ name: "s", values: [123456790], ohlc: [[123456789, 123456799, 123456780, 123456790]] }],
      },
    };
    t.app.artifacts!.create(scope, { kind: "chart", title: "차트", ...chart } as never);
    const marker = () =>
      (
        t.db.$client
          .prepare(
            "select count(*) as n from artifact_versions where instr(content, 'agentlee:artifact-redacted') > 0",
          )
          .get() as { n: number }
      ).n;
    // A number of its data (masked, the chart no longer fits its kind: the unreadable text) and that text's own words.
    register("123456799", "agentlee:artifact-redacted");
    await vi.waitFor(() => expect(t.app.storedRescrub!.failed()).toBeGreaterThan(0), { timeout: 10_000 });
    expect(marker()).toBe(0);
    expect(() => t.app.artifacts!.create(scope, { kind: "chart", title: "차트", ...chart } as never)).toThrow(
      "artifact_redacted",
    );
    expect(marker()).toBe(0);
  }, 20_000);
});

/**
 * #362 C15, design v5 2.0 (row 34): what `storedParts` stores is what it would store again — its masking of the
 * joined texts goes on to where it stops changing (`settled`'s rule, its cap the same shape), and a result that changed
 * is checked once more. And an empty incremental scan of a JSON text is an empty final scan (the live judgement's units).
 */
describe("storedParts stores a fixed point (#362 C15 v5)", () => {
  const list = (name: string) =>
    placeTablePart(
      [{ name, category: "카페", address: "주소 1", roadAddress: "", lat: 37.5512, lng: 126.9688 }],
      "2026-12-20 12:00 KST",
    ) as MessagePart;
  const once = (parts: MessagePart[], registry: KnownSecrets) => {
    const r = storedParts(parts, { registry });
    expect(r.ok).toBe(true);
    return r.ok ? r.value : [];
  };

  it.each([2, 17, 40])(
    "the joined text loses one `abcd` and one `wxyz` each time it is masked — masked to where it stops (n = %i)",
    (n) => {
      const registry = new KnownSecrets();
      registry.add(`abcd${KNOWN_PLACEHOLDER}wxyz`, { fresh: true });
      const [a, b] = [list("합성 가게"), list("합성 서점")];
      const s = once(
        [
          { type: "text", text: `${"abcd".repeat(n)}${KNOWN_PLACEHOLDER}` },
          a,
          { type: "text", text: "wxyz".repeat(n) },
          b,
        ],
        registry,
      );
      expect(s).toEqual([{ type: "text", text: KNOWN_PLACEHOLDER }, a, { type: "text", text: "" }, b]);
      expect(once(s, registry)).toEqual(s);
    },
  );

  it("a match across a place list and its neighbour replaces the list only — the neighbour as storage masks it", () => {
    // Storage alone (no judgement before it): the list is never masked in part, and replaced before anything else.
    const registry = new KnownSecrets();
    const a = list("합성 가게");
    // From the list's last closing characters (no value of it ends in them) into the text after it.
    registry.add(`"}]}},{"type":"text","text":"이웃 글`, { fresh: true });
    const s = once([{ type: "text", text: "앞 글" }, a, { type: "text", text: "이웃 글 끝" }], registry);
    expect(s).toEqual([
      { type: "text", text: "앞 글" },
      { type: "text", text: KNOWN_PLACEHOLDER },
      { type: "text", text: "이웃 글 끝" },
    ]);
    expect(once(s, registry)).toEqual(s);
  });

  it("a part replaced whole that makes a value with the text after it: checked once more, stored as a fixed point", () => {
    // The tool call's input holds a value only its JSON text spells (replaced by the `[숨김]` text part); that part
    // and the text after it then join into another value — found only when the result is stored again.
    const registry = new KnownSecrets();
    registry.add(`"input":{"q":"zzqq7`, { fresh: true });
    registry.add(`${KNOWN_PLACEHOLDER}abcd합성`, { fresh: true });
    const s = once(
      [
        { type: "tool_call", id: "c1", name: "t", input: { q: "zzqq7 x" } },
        { type: "text", text: "abcd합성 글" },
      ],
      registry,
    );
    expect(s[0]).toEqual({ type: "text", text: KNOWN_PLACEHOLDER });
    expect(s.map((p) => (p.type === "text" ? p.text : "")).join("")).not.toContain(
      `${KNOWN_PLACEHOLDER}abcd합성`,
    );
    expect(once(s, registry)).toEqual(s);
  });

  it("random parts and values (the mask's own text among them): stored twice is stored once", () => {
    const rand = rng(297362);
    const bits = ["ab", "cd", KNOWN_PLACEHOLDER, "가"];
    const word = (k: number) => Array.from({ length: k }, () => bits[rand(bits.length)]).join("");
    for (let round = 0; round < 3000; round++) {
      const registry = new KnownSecrets();
      // A value around the mask's text (the shape that made one masking not enough), and others at random.
      registry.add(`ab${KNOWN_PLACEHOLDER}cd`, { fresh: true });
      for (let v = 0; v < rand(3); v++) registry.add(word(3 + rand(3)), { fresh: true });
      const parts: MessagePart[] = Array.from({ length: 2 + rand(4) }, () => {
        const k = rand(4);
        if (k === 3) return list(word(2));
        return { type: k === 2 ? "reasoning" : "text", text: word(1 + rand(8)) } as MessagePart;
      });
      const r = storedParts(parts, { registry });
      if (!r.ok) continue;
      const again = storedParts(r.value, { registry });
      expect(again.ok && again.value, JSON.stringify({ round, parts, values: registry.list() })).toEqual(
        r.value,
      );
    }
  });

  it("random JSON texts: no complete match (`knownMasks`, tail off) exactly when no final hit", () => {
    const rand = rng(155159);
    const bits = ["ab", "%61", "\\u0062", "\\", '\\"', "c", "가"];
    const word = (k: number) => Array.from({ length: k }, () => bits[rand(bits.length)]).join("");
    for (let round = 0; round < 300; round++) {
      const registry = new KnownSecrets();
      registry.add(`ab${word(3)}`, { fresh: true });
      const text = JSON.stringify([{ type: "text", text: word(2 + rand(12)) }, { n: word(3) }]);
      expect(knownMasks(text, { tail: false, registry }).length > 0, text).toBe(
        finalHits(text, registry).length > 0,
      );
    }
  });
});

/** A seeded generator of integers below `n` (mulberry32, as the incremental scan's random tests). */
function rng(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
