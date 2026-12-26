import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  ArtifactRefPart,
  CitationNotePart,
  CitationRefPart,
  CSRF_HEADER,
  DividerPart,
  FileRefPart,
  FINANCE_DISCLAIMER,
  FinanceKind,
  FinanceMissing,
  ISO_WITH_OFFSET,
  Message,
  ReasoningPart,
  ResearchPart,
  SharedView,
  TablePart,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  type FinanceNotePart,
  type MessagePart,
  type Run,
  type StreamEvent,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { financeResults } from "../src/db/schema.js";
import { finalize } from "../src/finance/records.js";
import { RuntimeRegistry, type RuntimeAdapter } from "../src/runtime/adapter.js";
import { ClaudeAdapter } from "../src/runtime/claude.js";
import { CODEX_MODELS, CodexAdapter } from "../src/runtime/codex.js";
import { FakeRuntime, type FakeScript, type FakeStep, defaultScript } from "../src/runtime/fake.js";
import { RunManager } from "../src/runtime/runs.js";
import { replayQuery, sdk, type ReplayLog } from "./helpers/claude-replay.js";
import { cx, newLog, replaySpawn } from "./helpers/codex-replay.js";
import { loadFixtures, replayWorker, sixMonthHistory } from "./helpers/finance-replay.js";
import { liveCall } from "./helpers/live-mcp.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The common finance output check under the run manager (#30, #185): every answer that called a finance tool — any
 * user, scheduled runs, either runtime — ends with the server's note (sources, as-of, what the answer left out, the
 * disclaimer — #256: only when it called an investment tool, not for the exchange rate alone); an answer that called
 * none gets none, whatever came before it in the conversation (#185).
 * Completion criterion: "AAPL, 005930 현재가" in both runtimes → 출처·기준 시각·면책.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const tmp = () => {
  const d = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "finance-runs-"));
  closers.push(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");
const exchanges = loadFixtures()
  .filter((f) => ["us_quote-saturday", "kr_quote-saturday", "fx_usdkrw-saturday"].includes(f.name))
  .flatMap((f) => f.fixture.exchanges);
/**
 * #256: the exchange rate's source and as-of (the `fx_usdkrw-saturday` fixture, and FakeRuntime `/finance fx`) — since
 * #324 in KST, the close with its own date. `FX_LABEL_BEFORE`: the same rate as answers stored before #324 have it.
 */
const FX_LABEL = "Yahoo Finance · 2026-11-13 종가 (11-14 06:59 KST)";
const FX_LABEL_BEFORE = "Yahoo Finance · 2026-11-13 16:59 ET 종가";
/** #324 (C16): the fixture's `previous` — Thursday's close, no longer the rate's own stamp. */
const FX_PREVIOUS_LABEL = "Yahoo Finance · 2026-11-12 종가 (11-13 07:00 KST)";

async function start(runtimes: RuntimeRegistry, asked = SATURDAY, answers = exchanges) {
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0 },
    mcp: {
      skills: [SELFTEST_SKILL],
      egress: () => ({
        endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
        close: async () => {},
      }),
      finance: { worker: replayWorker(answers).worker, now: () => asked },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const send = async (cookie: string, conversationId: string, text: string, runtime?: string) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/messages`,
      headers: {
        host: "localhost:3000",
        cookie,
        origin: "http://localhost:3000",
        [CSRF_HEADER]: "1",
        "content-type": "application/json",
      },
      payload: { text, ...(runtime ? { runtime } : {}) },
    });
    expect(res.statusCode, res.body).toBe(201);
    const run = (res.json() as { run: Run }).run;
    return waitRun(app, run.id);
  };
  return { app, db, f, send };
}

async function waitRun(app: App, id: string) {
  for (let i = 0; i < 500; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      const events = app.runs!.eventsAfter(id, -1).map((e) => e.data);
      return {
        run: r,
        parts,
        events,
        note: parts.find((p): p is FinanceNotePart => p.type === "finance_note"),
      };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

const fake = (script: FakeScript = defaultScript) => {
  const r = new RuntimeRegistry();
  r.register(new FakeRuntime({ script }));
  return r;
};

/** A request as the signed-in screen sends it (origin and CSRF header on a write). */
function request(app: App, cookie: string, method: "GET" | "POST", url: string, payload?: object) {
  return app.inject({
    method,
    url,
    headers: {
      host: "localhost:3000",
      cookie,
      ...(method === "POST"
        ? { origin: "http://localhost:3000", [CSRF_HEADER]: "1", "content-type": "application/json" }
        : {}),
    },
    ...(payload ? { payload } : {}),
  });
}

type Family = Awaited<ReturnType<typeof createFamily>>;
type Listed = { role: string; parts: MessagePart[] };

/**
 * The finance note of a conversation's last answer read again (#256, C4·C5): as the owner opens it again and as the
 * family member it is shared with sees it (`GET /api/shares/:id/view`).
 */
async function readAgain(app: App, f: Family, conversationId: string) {
  const mine = await request(app, f.cookies.owner, "GET", `/api/conversations/${conversationId}/messages`);
  expect(mine.statusCode, mine.body).toBe(200);
  const share = await request(app, f.cookies.owner, "POST", `/api/conversations/${conversationId}/shares`, {
    target: { audience: "users", userIds: [f.users.shared.id] },
    mode: "live",
  });
  expect(share.statusCode, share.body).toBe(201);
  const shareId = (share.json() as { id: string }).id;
  const view = await request(app, f.cookies.shared, "GET", `/api/shares/${shareId}/view`);
  expect(view.statusCode, view.body).toBe(200);
  const noteOf = (messages: Listed[]) =>
    messages
      .filter((m) => m.role === "assistant")
      .at(-1)
      ?.parts.find((p) => p.type === "finance_note");
  return {
    reread: noteOf((mine.json() as { items: Listed[] }).items),
    shared: noteOf((view.json() as { messages: Listed[] }).messages),
  };
}

describe("finance output check under the run manager (#30)", () => {
  it("an answer that used a finance tool gets the note — flagged when it left out source and as-of", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    const a = await send(f.cookies.owner, c.id, "/finance");
    expect(a.run.status).toBe("done");
    expect(a.note).toEqual({
      type: "finance_note",
      sources: [
        expect.objectContaining({ label: "Yahoo Finance · 2026-11-13 16:00 ET 종가" }),
        expect.objectContaining({ label: "네이버 증권 · 2026-11-13 15:30 KST 종가" }),
      ],
      missing: ["source", "as_of"],
      disclaimer: FINANCE_DISCLAIMER,
    });
    // The note is the last part, and it went out on the stream before `done`.
    expect(a.parts.at(-1)).toEqual(a.note);
    const types = a.events.map((e: StreamEvent) => e.type);
    expect(types.slice(-2)).toEqual(["part_update", "done"]);
    const c2 = app.conversations!.create(f.users.owner.id);
    const b = await send(f.cookies.owner, c2.id, "/finance cited");
    expect(b.note?.missing).toEqual([]);
    expect(b.note?.disclaimer).toBe(FINANCE_DISCLAIMER);
  });

  it("#185 production case: follow-ups that call no finance tool get no note — figures or not", async () => {
    const { app, db, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    expect((await send(f.cookies.owner, c.id, "/finance")).note).toBeDefined();
    // Nothing is kept for later answers' checks any more (the conversation-wide carry-over is gone).
    expect(db.select().from(financeResults).all()).toEqual([]);
    // The fake echoes the message: answers with figures, a price equal to the earlier result, a general answer.
    for (const text of [
      "원화로 51만 원 정도",
      "349.8달러입니다.",
      "음성 전사는 최대 2시간까지 돼요. 진행자 1명, 게스트 2명이면 화자 3명으로 나눠요.",
    ]) {
      const r = await send(f.cookies.owner, c.id, text);
      expect(r.run.status, text).toBe("done");
      expect(
        r.parts.filter((p) => p.type === "finance_note" || p.type === "citation_note"),
        text,
      ).toEqual([]);
    }
  });

  it("a follow-up that queries again gets its own note: sources, as-of times and the disclaimer", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    await send(f.cookies.owner, c.id, "/finance");
    expect((await send(f.cookies.owner, c.id, "종가라는 뜻이야?")).note).toBeUndefined();
    const again = await send(f.cookies.owner, c.id, "/finance cited");
    expect(again.note).toEqual({
      type: "finance_note",
      sources: [
        expect.objectContaining({ label: "Yahoo Finance · 2026-11-13 16:00 ET 종가", delayed: false }),
        expect.objectContaining({ label: "네이버 증권 · 2026-11-13 15:30 KST 종가", delayed: false }),
      ],
      missing: [],
      disclaimer: FINANCE_DISCLAIMER,
    });
  });

  it("an ETF price written after the brand is checked as a figure (review #93 round 3)", async () => {
    const meta = {
      source: "네이버 증권",
      asOf: "2026-11-13T15:30:00+09:00",
      timeZone: "Asia/Seoul",
      delayed: false,
      kind: "close",
    } as const;
    const etf = finalize("kr_etf", { code: "069500", name: "KODEX 200", price: { value: 84540, ...meta } });
    const script: FakeScript = (input, memory) =>
      input.text === "KODEX 200 시세"
        ? [
            { tool: "mcp__agentlee__kr_etf", ms: 0, input: { code: "069500" }, output: etf },
            { text: "KODEX 84540원입니다." },
          ]
        : defaultScript(input, memory);
    const { app, f, send } = await start(fake(script));
    const c = app.conversations!.create(f.users.owner.id);
    // The answer states the price after the brand only: it is a figure, so it is flagged.
    const r = await send(f.cookies.owner, c.id, "KODEX 200 시세");
    expect(r.note).toMatchObject({
      sources: [expect.objectContaining({ label: "네이버 증권 · 2026-11-13 15:30 KST 종가" })],
      missing: ["source", "as_of"],
      disclaimer: FINANCE_DISCLAIMER,
    });
  });

  it("a partial finance answer recovered after a restart gets the note", async () => {
    const hang: FakeScript = (input, memory) => [
      ...defaultScript({ ...input, text: "/finance" }, memory),
      { delayMs: 60_000 },
    ];
    const { app, db, f } = await start(fake(hang));
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    for (let i = 0; i < 300; i++) {
      const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
      if (parts.some((p) => p.type === "text" && p.text.includes("206,000"))) break;
      await new Promise((res) => setTimeout(res, 10));
    }
    // The process dies mid-run: a new manager over the same database recovers it.
    const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
    expect(manager.recover()).toBe(1);
    const row = manager.get(r.run.id)!;
    expect(row).toMatchObject({ status: "failed", errorCode: "server_restart" });
    const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
    const note = parts.find((p): p is FinanceNotePart => p.type === "finance_note");
    expect(note).toMatchObject({ missing: ["source", "as_of"], disclaimer: FINANCE_DISCLAIMER });
    expect(note!.sources).toHaveLength(2);
    expect(manager.eventsAfter(r.run.id, -1).map((e) => e.data.type)).toContain("part_update");
  });

  it("scheduled runs (purpose schedule) go through the same check", async () => {
    const { app, f } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      purpose: "schedule",
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "/finance" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    const done = await waitRun(app, r.run.id);
    expect(done.note?.disclaimer).toBe(FINANCE_DISCLAIMER);
    expect(done.note?.sources).toHaveLength(2);
  });

  it("a stopped answer keeps its note too", async () => {
    const slow: FakeScript = (input, memory) => [
      ...defaultScript({ ...input, text: "/finance" }, memory).slice(0, 2),
      { text: "AAPL 348.51달러, " },
      { delayMs: 5000 },
      { text: "끝" },
    ];
    const { app, f } = await start(fake(slow));
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    for (let i = 0; i < 200; i++) {
      const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
      if (parts.some((p) => p.type === "text")) break;
      await new Promise((res) => setTimeout(res, 10));
    }
    await app.runs!.interrupt(r.run.id);
    const done = await waitRun(app, r.run.id);
    expect(done.run.status).toBe("interrupted");
    expect(done.note?.missing).toEqual(["source", "as_of"]);
  });
});

// ---- #256: the exchange rate alone --------------------------------------------------------------------------

describe("#256: an answer whose only finance tool was the exchange rate — no investment disclaimer", () => {
  const fxNote = (missing: string[]) => ({
    type: "finance_note",
    sources: [expect.objectContaining({ label: FX_LABEL })],
    missing,
    disclaimer: "",
  });

  it("its source, as-of and warning as before, no disclaimer — streamed, stored, read again and shared the same", async () => {
    const { app, f, send } = await start(fake());
    for (const [command, missing] of [
      ["/finance fx", ["source", "as_of"]],
      ["/finance fx cited", []],
    ] as const) {
      const c = app.conversations!.create(f.users.owner.id);
      const r = await send(f.cookies.owner, c.id, command);
      expect(r.run.status, command).toBe("done");
      expect(r.note, command).toEqual(fxNote([...missing]));
      // The tool's own result has no disclaimer either (C6): the FakeRuntime builds it as the tool does.
      const result = r.parts.find((p) => p.type === "tool_result");
      expect(result?.output, command).toMatchObject({ tool: "fx_usdkrw", pair: "USD/KRW" });
      expect(result?.output, command).not.toHaveProperty("disclaimer");
      // Streamed before `done` (the last part update), stored, opened again and seen by the person it is shared with.
      expect(r.events.filter((e) => e.type === "part_update").at(-1), command).toMatchObject({
        part: r.note,
      });
      expect(await readAgain(app, f, c.id), command).toEqual({ reread: r.note, shared: r.note });
    }
  });

  it("with an investment tool too — answered or failed — the disclaimer stays (C2)", async () => {
    const failedQuote: FakeStep = {
      tool: "mcp__agentlee__us_quote",
      ms: 0,
      input: { symbol: "AAPL" },
      output: { error: "finance_not_found" },
      isError: true,
    };
    const script: FakeScript = (input, memory) => {
      const fx = defaultScript({ ...input, text: "/finance fx cited" }, memory);
      const quote = defaultScript({ ...input, text: "/finance" }, memory)[0]!;
      if (input.text === "시세와 환율") return [quote, ...fx];
      if (input.text === "환율과 실패한 시세") return [fx[0]!, failedQuote, ...fx.slice(1)];
      return defaultScript(input, memory);
    };
    const { app, f, send } = await start(fake(script));
    for (const text of ["시세와 환율", "환율과 실패한 시세"]) {
      const c = app.conversations!.create(f.users.owner.id);
      const r = await send(f.cookies.owner, c.id, text);
      expect(r.run.status, text).toBe("done");
      expect(r.note?.disclaimer, text).toBe(FINANCE_DISCLAIMER);
      expect(
        r.note?.sources.map((s) => s.label),
        text,
      ).toContain(FX_LABEL);
    }
  });

  it("review 1: a refused exchange-rate call and an unbacked [1] — both notes stored, the finance one with nothing to show", async () => {
    const script: FakeScript = (input, memory) =>
      input.text === "환율 2년치"
        ? [
            {
              tool: "mcp__agentlee__fx_usdkrw",
              ms: 0,
              input: { range: "2y" },
              output: { error: "finance_bad_input" },
              isError: true,
            },
            { text: "환율을 가져오지 못했어요[1]." },
          ]
        : defaultScript(input, memory);
    const { app, f, send } = await start(fake(script));
    const c = app.conversations!.create(f.users.owner.id);
    const r = await send(f.cookies.owner, c.id, "환율 2년치");
    expect(r.run.status).toBe("done");
    // No source, no warning, no disclaimer — and the citation note flags the marker: the screen shows that notice
    // alone (apps/web/test/source-note.test.ts, "#256 review 1").
    expect(r.note).toEqual({ type: "finance_note", sources: [], missing: [], disclaimer: "" });
    expect(r.parts.find((p) => p.type === "citation_note")).toMatchObject({
      unbacked: true,
      markers: [{ n: 1 }],
    });
  });

  it("a scheduled run follows the same rule", async () => {
    const { app, f } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      purpose: "schedule",
      prepare: () => ({
        user: app.conversations!.append(c.id, {
          role: "user",
          parts: [{ type: "text", text: "/finance fx" }],
        }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    const done = await waitRun(app, r.run.id);
    expect(done.note).toEqual(fxNote(["source", "as_of"]));
  });

  it("a partial answer recovered after a restart follows the same rule", async () => {
    const hang: FakeScript = (input, memory) => [
      ...defaultScript({ ...input, text: "/finance fx" }, memory),
      { delayMs: 60_000 },
    ];
    const { app, db, f } = await start(fake(hang));
    const c = app.conversations!.create(f.users.owner.id);
    const r = app.runs!.begin({
      conversationId: c.id,
      userId: f.users.owner.id,
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
    for (let i = 0; i < 300; i++) {
      const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
      if (parts.some((p) => p.type === "text" && p.text.includes("146만"))) break;
      await new Promise((res) => setTimeout(res, 10));
    }
    // The process dies mid-run: a new manager over the same database recovers it.
    const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
    expect(manager.recover()).toBe(1);
    expect(manager.get(r.run.id)).toMatchObject({ status: "failed", errorCode: "server_restart" });
    const parts = app.conversations!.messageById(r.assistant.id)!.parts as MessagePart[];
    expect(parts.find((p) => p.type === "finance_note")).toEqual(fxNote(["source", "as_of"]));
  });

  it("an answer stored before #256 — the exchange rate alone, with the disclaimer — reads as it was stored (C5)", async () => {
    const { app, f } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    const stored: FinanceNotePart = {
      type: "finance_note",
      sources: [
        {
          source: "Yahoo Finance",
          asOf: "2026-11-13T16:59:00-05:00",
          timeZone: "America/New_York",
          delayed: false,
          kind: "close",
          label: FX_LABEL_BEFORE,
        },
      ],
      missing: ["source", "as_of"],
      disclaimer: FINANCE_DISCLAIMER,
    };
    app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "GPU 비용을 원화로" }] });
    app.conversations!.append(c.id, {
      role: "assistant",
      status: "complete",
      parts: [
        { type: "tool_call", id: "c1", name: "fx_usdkrw", input: {} },
        { type: "tool_result", callId: "c1", output: { tool: "fx_usdkrw", pair: "USD/KRW" } },
        { type: "text", text: "GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요." },
        stored,
      ],
    });
    expect(await readAgain(app, f, c.id)).toEqual({ reread: stored, shared: stored });
  });
});

// ---- #324: answers stored before it, web builds from before it -------------------------------------------------

/**
 * The finance part as a web build from before #324 (`8edcef0`) reads it: the stamp's five fields and the label. The
 * rest of that build's message schemas is the current one (#324 changed only `FinanceMeta`), so these are its
 * `Message` and `SharedView` — what an open tab parses the message list and the shared view with.
 */
const BeforeFinanceNotePart = z.object({
  type: z.literal("finance_note"),
  sources: z
    .array(
      z.object({
        source: z.string().trim().min(1).max(80),
        asOf: z.string().regex(ISO_WITH_OFFSET),
        timeZone: z.string().min(1).max(64),
        delayed: z.boolean(),
        kind: FinanceKind,
        label: z.string().min(1).max(160),
      }),
    )
    .max(12),
  missing: z.array(FinanceMissing),
  disclaimer: z.string(),
});
/** A build's `Message` whose finance part is `note`. */
const messageWith = (note: typeof BeforeFinanceNotePart) =>
  Message.extend({
    parts: z.array(
      z.discriminatedUnion("type", [
        TextPart,
        ToolCallPart,
        ToolResultPart,
        CitationRefPart,
        ArtifactRefPart,
        FileRefPart,
        TablePart,
        DividerPart,
        note,
        CitationNotePart,
        ResearchPart,
        ReasoningPart,
      ]),
    ),
  });
const BeforeMessage = messageWith(BeforeFinanceNotePart);
const BeforeSharedView = SharedView.extend({ messages: z.array(BeforeMessage) });

describe("#324: answers stored before it and web builds from before it", () => {
  /** The last assistant message's parts in a message list. */
  const lastAnswer = (items: Listed[]) => items.filter((m) => m.role === "assistant").at(-1)!.parts;

  it("C6: a stored answer keeps its ET labels — its note, its table part and its chart version: reread, shared, forked", async () => {
    const { app, f } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    const RATE = "Yahoo Finance · 2026-11-13 17:00 ET 종가";
    const note: FinanceNotePart = {
      type: "finance_note",
      sources: [
        {
          source: "Yahoo Finance",
          asOf: "2026-11-13T17:00:00-05:00",
          timeZone: "America/New_York",
          delayed: false,
          kind: "close",
          label: RATE,
        },
      ],
      missing: [],
      disclaimer: FINANCE_DISCLAIMER,
    };
    const table: MessagePart = {
      type: "table",
      columns: [
        { key: "c0", label: "날짜" },
        { key: "c1", label: "환율 출처·기준 시각" },
      ],
      rows: [{ c0: "2026-11-13", c1: RATE }],
    };
    const spec = {
      type: "line",
      title: "AAPL, 005930 6개월 수익률 비교",
      labels: ["2026-11-12", "2026-11-13"],
      series: [{ name: "AAPL", values: [1.2, 2.4] }],
      sources: ["AAPL: Yahoo Finance · 2026-05-14 ~ 2026-11-13 16:00 ET 종가"],
      notes: ["환율: Yahoo Finance USD/KRW 일별 종가 — 최근 환율 1462.35 (2026-11-13 17:00 ET 종가)"],
    };
    const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
    const chart = app.artifacts!.create(scope, { kind: "chart", title: spec.title, chart: spec }).artifact;
    app.conversations!.append(c.id, {
      role: "user",
      parts: [{ type: "text", text: "AAPL, 005930 6개월 비교" }],
    });
    app.conversations!.append(c.id, {
      role: "assistant",
      status: "complete",
      parts: [{ type: "text", text: "같은 데이터로 비교했어요." }, table, note],
    });
    const stored = [{ type: "text", text: "같은 데이터로 비교했어요." }, table, note];
    // Reread by the owner, and seen through a live share.
    const mine = await request(app, f.cookies.owner, "GET", `/api/conversations/${c.id}/messages`);
    expect(lastAnswer((mine.json() as { items: Listed[] }).items)).toEqual(stored);
    const share = await request(app, f.cookies.owner, "POST", `/api/conversations/${c.id}/shares`, {
      target: { audience: "users", userIds: [f.users.shared.id] },
      mode: "live",
    });
    expect(share.statusCode, share.body).toBe(201);
    const shareId = (share.json() as { id: string }).id;
    const view = await request(app, f.cookies.shared, "GET", `/api/shares/${shareId}/view`);
    expect(lastAnswer((view.json() as { messages: Listed[] }).messages)).toEqual(stored);
    // Forked: the copy's parts are the stored ones.
    const fork = await request(app, f.cookies.shared, "POST", `/api/shares/${shareId}/fork`, {});
    expect(fork.statusCode, fork.body).toBe(201);
    const forkId = (fork.json() as { conversation: { id: string } }).conversation.id;
    const copied = await request(app, f.cookies.shared, "GET", `/api/conversations/${forkId}/messages`);
    expect(lastAnswer((copied.json() as { items: Listed[] }).items)).toEqual(stored);
    // The chart version: as stored, for the owner and through a share of the chart.
    const version = async (cookie: string) => {
      const r = await request(app, cookie, "GET", `/api/artifacts/${chart.id}/versions/1`);
      expect(r.statusCode, r.body).toBe(200);
      return JSON.parse((r.json() as { content: string }).content) as typeof spec;
    };
    expect(await version(f.cookies.owner)).toMatchObject({ sources: spec.sources, notes: spec.notes });
    const chartShare = await request(app, f.cookies.owner, "POST", `/api/artifacts/${chart.id}/shares`, {
      target: { audience: "users", userIds: [f.users.shared.id] },
      mode: "live",
    });
    expect(chartShare.statusCode, chartShare.body).toBe(201);
    expect(await version(f.cookies.shared)).toMatchObject({ sources: spec.sources, notes: spec.notes });
  });

  it("C7: a build from before #324 reads the new answers — the message list and the shared view parse, the labels show", async () => {
    const { app, f, send } = await start(fake());
    const c = app.conversations!.create(f.users.owner.id);
    const r = await send(f.cookies.owner, c.id, "/finance fx cited");
    expect(r.note).toMatchObject({ sources: [{ label: FX_LABEL, market: "FX" }] });
    // An answer whose history row was only the time asked (#310: `queried`), as the server stores it.
    const queried: FinanceNotePart = {
      type: "finance_note",
      sources: [
        {
          source: "네이버 증권",
          asOf: "2026-12-14T10:15:00+09:00",
          timeZone: "Asia/Seoul",
          delayed: true,
          kind: "intraday",
          queried: true,
          label: "네이버 증권 · 2026-12-14 10:15 KST 조회 기준 장중 (지연)",
        },
      ],
      missing: [],
      disclaimer: FINANCE_DISCLAIMER,
    };
    app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "삼성전자 최근 3일" }] });
    app.conversations!.append(c.id, {
      role: "assistant",
      status: "complete",
      parts: [{ type: "text", text: "최근 3일이에요." }, queried],
    });
    const mine = await request(app, f.cookies.owner, "GET", `/api/conversations/${c.id}/messages`);
    expect(mine.statusCode, mine.body).toBe(200);
    const share = await request(app, f.cookies.owner, "POST", `/api/conversations/${c.id}/shares`, {
      target: { audience: "users", userIds: [f.users.shared.id] },
      mode: "live",
    });
    const view = await request(
      app,
      f.cookies.shared,
      "GET",
      `/api/shares/${(share.json() as { id: string }).id}/view`,
    );
    expect(view.statusCode, view.body).toBe(200);
    const items = (mine.json() as { items: unknown[] }).items;
    // Both builds read them: the current one keeps the new fields, the one before drops them and shows the label.
    for (const [schemaName, list] of [
      ["current", Message.array().parse(items)],
      ["before #324", BeforeMessage.array().parse(items)],
      ["shared, current", SharedView.parse(view.json()).messages],
      ["shared, before #324", BeforeSharedView.parse(view.json()).messages],
    ] as const) {
      const notes = list.flatMap((m: { parts: (typeof list)[number]["parts"][number][] }) =>
        m.parts.filter((p) => p.type === "finance_note"),
      );
      expect(
        notes.map((n) => n.sources.map((x) => x.label)),
        schemaName,
      ).toEqual([[FX_LABEL], ["네이버 증권 · 2026-12-14 10:15 KST 조회 기준 장중 (지연)"]]);
    }
  });
});

// ---- #400: every source in the note, merged before it is stored ------------------------------------------------

/** These answers hold a result of 127 rows, scanned for known secrets at every read: seconds under load. */
const SLOW = 20_000;
/** What `/finance history` stores (C1): its 127 daily closes as one line. */
const HISTORY_NOTE: FinanceNotePart = {
  type: "finance_note",
  sources: [
    {
      source: "Yahoo Finance",
      asOf: "2026-12-18T16:00:00-05:00",
      timeZone: "America/New_York",
      delayed: false,
      kind: "close",
      label: "Yahoo Finance · 2026-06-22 ~ 2026-12-18 16:00 ET 종가 (127개)",
    },
  ],
  missing: ["source", "as_of"],
  disclaimer: FINANCE_DISCLAIMER,
};
/** The finance part as the build right before #400's server change reads it (`0a233d1`, the same in `0366f55`). */
const Before400FinanceNotePart = BeforeFinanceNotePart.extend({
  sources: z
    .array(
      BeforeFinanceNotePart.shape.sources.element.extend({
        market: z.literal("FX").optional(),
        queried: z.literal(true).optional(),
      }),
    )
    .max(12),
});

describe("#400: the note holds every source, merged — stored, recovered, stopped, asked again, read by older builds", () => {
  const history = defaultScript({ text: "/finance history" } as Parameters<FakeScript>[0], []);
  /** Seven providers' closes of two days: 14 lines, nothing to merge. */
  const fourteen = ["가", "나", "다", "라", "마", "바", "사"].flatMap((source) =>
    ["2026-12-18", "2026-12-17"].map((day) => ({
      ...HISTORY_NOTE.sources[0]!,
      source,
      asOf: `${day}T16:00:00-05:00`,
      label: `${source} · ${day} 16:00 ET 종가`,
    })),
  );
  const quote = (sources: object[], tool = "us_quote"): FakeStep => ({
    tool: `mcp__agentlee__${tool}`,
    ms: 0,
    input: {},
    output: { sources },
  });
  const begin = (app: App, userId: string) => {
    const c = app.conversations!.create(userId);
    return app.runs!.begin({
      conversationId: c.id,
      userId,
      prepare: () => ({
        user: app.conversations!.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] }),
        assistant: app.conversations!.append(c.id, { role: "assistant", parts: [], status: "pending" }),
      }),
    });
  };
  const partsOf = (app: App, id: string) => app.conversations!.messageById(id)!.parts as MessagePart[];
  const wroteText = async (app: App, id: string) => {
    for (let i = 0; i < 300; i++) {
      if (partsOf(app, id).some((p) => p.type === "text")) return;
      await new Promise((res) => setTimeout(res, 10));
    }
    throw new Error("no text");
  };
  const notesIn = (parts: readonly MessagePart[]) => parts.filter((p) => p.type === "finance_note");

  it(
    "C1·C8 (c): the stored note is one line of all 127 — and again when the answer is made again",
    async () => {
      const { app, f, send } = await start(fake());
      const c = app.conversations!.create(f.users.owner.id);
      const a = await send(f.cookies.owner, c.id, "/finance history");
      expect(a.run.status).toBe("done");
      expect(notesIn(a.parts)).toEqual([HISTORY_NOTE]);
      expect(a.events.filter((e) => e.type === "part_update").at(-1)).toMatchObject({ part: HISTORY_NOTE });
      const url = `/api/conversations/${c.id}/messages/${a.run.assistantMessageId}/regenerate`;
      const again = await request(app, f.cookies.owner, "POST", url, {});
      expect(again.statusCode, again.body).toBe(200);
      const b = await waitRun(app, (again.json() as { run: Run }).run.id);
      expect(b.run.assistantMessageId).not.toBe(a.run.assistantMessageId);
      expect(notesIn(b.parts)).toEqual([HISTORY_NOTE]);
    },
    SLOW,
  );

  it(
    "C8 (a)·(b): stopped while it was written, and recovered after a restart — the same one line",
    async () => {
      const { app, db, f } = await start(fake(() => [...history, { delayMs: 60_000 }]));
      const stopped = begin(app, f.users.owner.id);
      await wroteText(app, stopped.assistant.id);
      await app.runs!.interrupt(stopped.run.id);
      const done = await waitRun(app, stopped.run.id);
      expect(done.run.status).toBe("interrupted");
      expect(notesIn(done.parts)).toEqual([HISTORY_NOTE]);

      const cut = begin(app, f.users.owner.id);
      await wroteText(app, cut.assistant.id);
      const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
      expect(manager.recover()).toBe(1);
      expect(manager.get(cut.run.id)).toMatchObject({ status: "failed", errorCode: "server_restart" });
      expect(notesIn(partsOf(app, cut.assistant.id))).toEqual([HISTORY_NOTE]);
    },
    SLOW,
  );

  it("C9: a note its schema refuses — the answer is stored and ends as usual, without one", async () => {
    // Three labels of 151 characters: each a source, their merged label too long (169).
    const long = [18, 17, 16].map((d) => ({
      ...HISTORY_NOTE.sources[0]!,
      asOf: `2026-12-${d}T16:00:00-05:00`,
      label: `Yahoo Finance · 2026-12-${d} 16:00 ET 종가`.padEnd(151, "글"),
    }));
    const { app, f, send } = await start(fake(() => [quote(long), { text: "3달러예요." }]));
    const c = app.conversations!.create(f.users.owner.id);
    const r = await send(f.cookies.owner, c.id, "시세");
    expect(r.run.status).toBe("done");
    expect(r.events.at(-1)).toMatchObject({ type: "done", status: "complete" });
    expect(r.parts.at(-1)).toEqual({ type: "text", text: "3달러예요." });
    expect(notesIn(r.parts)).toEqual([]);
  });

  it(
    "C6 (d)·C7: builds from before read the new notes — the list and the shared view; the share and the fork keep `more`",
    async () => {
      const naver = {
        ...HISTORY_NOTE.sources[0]!,
        source: "네이버 증권",
        asOf: "2026-12-18T15:30:00+09:00",
        timeZone: "Asia/Seoul",
        label: "네이버 증권 · 2026-12-18 15:30 KST 종가",
      };
      const [called, text] = history as [{ output: { sources: object[] } }, FakeStep];
      // The rows left out: only the sources are under test, and every read of the conversation scans the results.
      const us = quote(called.output.sources, "us_history");
      const script: FakeScript = (input) =>
        input.text === "이력과 시세"
          ? [us, quote([naver], "kr_quote"), text]
          : [input.text === "열네 줄" ? quote(fourteen) : us, text];
      const { app, f, send } = await start(fake(script));
      const c = app.conversations!.create(f.users.owner.id);
      const stored: MessagePart[] = [];
      for (const text of ["이력", "이력과 시세", "열네 줄"])
        stored.push(...notesIn((await send(f.cookies.owner, c.id, text)).parts));
      expect(stored).toEqual([
        HISTORY_NOTE,
        { ...HISTORY_NOTE, sources: [HISTORY_NOTE.sources[0], naver] },
        { ...HISTORY_NOTE, sources: fourteen.slice(0, 12), more: fourteen.slice(12) },
      ]);

      const mine = await request(app, f.cookies.owner, "GET", `/api/conversations/${c.id}/messages`);
      const share = await request(app, f.cookies.owner, "POST", `/api/conversations/${c.id}/shares`, {
        target: { audience: "users", userIds: [f.users.shared.id] },
        mode: "live",
      });
      const shareUrl = `/api/shares/${(share.json() as { id: string }).id}`;
      const view = await request(app, f.cookies.shared, "GET", `${shareUrl}/view`);
      expect([mine.statusCode, view.statusCode]).toEqual([200, 200]);
      const items = (mine.json() as { items: unknown[] }).items;
      const notesOf = (messages: readonly { parts: readonly { type: string }[] }[]) =>
        messages.flatMap((m) => m.parts.filter((p) => p.type === "finance_note"));

      // The current build reads all of it, the builds before it the first twelve lines: nothing fails to parse.
      expect(notesOf(Message.array().parse(items))).toEqual(stored);
      expect(notesOf(SharedView.parse(view.json()).messages)).toEqual(stored);
      const firstTwelve = stored.map((n) => ({ ...n, more: undefined }));
      for (const note of [BeforeFinanceNotePart, Before400FinanceNotePart]) {
        const before = messageWith(note);
        expect(notesOf(before.array().parse(items))).toEqual(firstTwelve);
        const shared = SharedView.extend({ messages: z.array(before) }).parse(view.json());
        expect(notesOf(shared.messages)).toEqual(firstTwelve);
      }

      const fork = await request(app, f.cookies.shared, "POST", `${shareUrl}/fork`, {});
      expect(fork.statusCode, fork.body).toBe(201);
      const forkId = (fork.json() as { conversation: { id: string } }).conversation.id;
      const copied = await request(app, f.cookies.shared, "GET", `/api/conversations/${forkId}/messages`);
      expect(notesOf((copied.json() as { items: Listed[] }).items)).toEqual(stored);
    },
    SLOW,
  );
});

// ---- both runtimes ------------------------------------------------------------------------------------------

const PROMPT = "AAPL, 005930 현재가";
const CALLS = [
  { id: "f1", tool: "us_quote", args: { symbol: "AAPL" } },
  { id: "f2", tool: "kr_quote", args: { code: "005930" } },
];
/** Claude answers citing the labels; Codex leaves them out — the server's note is there either way. */
const CLAUDE_ANSWER =
  "AAPL은 349.80달러(Yahoo Finance · 2026-11-13 16:00 ET 종가), 삼성전자(005930)는 206,000원(네이버 증권 · 2026-11-13 15:30 KST 종가)이에요. 오늘은 토요일이라 금요일 종가예요.";
const CODEX_ANSWER = "AAPL은 349.80달러, 삼성전자는 206,000원이에요.";
/** #256, the production case: a GPU cost converted to won with the exchange rate alone (a real `fx_usdkrw` call). */
const FX_PROMPT = "GPU 서버 한 달 1,000달러면 원화로 얼마야?";
const FX_CALL = { id: "x1", tool: "fx_usdkrw", args: {} };
const CLAUDE_FX_ANSWER =
  "Yahoo Finance · 2026-11-13 16:59 ET 종가 환율 1,462.35원 기준으로, GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요.";
const CODEX_FX_ANSWER = "GPU 서버 한 달 비용 1,000달러는 약 146만 원이에요.";

/** The adapter as the default runtime id's stand-in (connection choice is tested in connections.test.ts). */
const unwired = (a: RuntimeAdapter): RuntimeAdapter => ({
  id: a.id,
  capabilities: () => ({ ...a.capabilities(), needsConnection: false }),
  start: (c) => a.start(c),
  resume: (id, c) => a.resume(id, c),
});

/** #400: six months of daily closes (`sixMonthHistory`), asked on Saturday 2026-12-19 — one answer for both runtimes. */
const HISTORY_PROMPT = "TEST 6개월 일봉";
const HISTORY_CALL = { id: "h1", tool: "us_history", args: { symbol: "TEST", range: "6mo", interval: "1d" } };
const HISTORY_ANSWER = "TEST는 최근 6개월 동안 189달러에서 220.5달러로 올랐어요.";

function claude(): RuntimeAdapter {
  const root = tmp();
  const log: ReplayLog = { options: [], prompts: [], interrupts: 0, closes: 0 };
  return new ClaudeAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-ant-api03-TESTKEY-" + "x".repeat(20) },
    }),
    query: replayQuery(
      {
        [PROMPT]: [
          sdk.init({ session: crypto.randomUUID() }),
          ...CALLS.map((c) => liveCall(c.id, c.tool, c.args) as unknown as SDKMessage),
          sdk.delta(CLAUDE_ANSWER),
          sdk.result(),
        ],
        [FX_PROMPT]: [
          sdk.init({ session: crypto.randomUUID() }),
          liveCall(FX_CALL.id, FX_CALL.tool, FX_CALL.args) as unknown as SDKMessage,
          sdk.delta(CLAUDE_FX_ANSWER),
          sdk.result(),
        ],
        [HISTORY_PROMPT]: [
          sdk.init({ session: crypto.randomUUID() }),
          liveCall(HISTORY_CALL.id, HISTORY_CALL.tool, HISTORY_CALL.args) as unknown as SDKMessage,
          sdk.delta(HISTORY_ANSWER),
          sdk.result(),
        ],
      },
      log,
      1,
    ),
    spawn: () => {
      throw new Error("not spawned in replay");
    },
  });
}

function codex(): RuntimeAdapter {
  const root = tmp();
  return new CodexAdapter({
    connection: () => ({
      id: "c1",
      dir: path.join(root, "conn"),
      auth: { kind: "api_key", apiKey: "sk-proj-TESTKEY" + "x".repeat(30) },
    }),
    spawn: replaySpawn(
      {
        [PROMPT]: {
          threadId: cx.threadId,
          turnId: cx.turnId,
          messages: [
            ...CALLS.map((c) => liveCall(c.id, c.tool, c.args) as unknown as Record<string, unknown>),
            cx.delta(CODEX_ANSWER),
            cx.usage(cx.tokens(10, 0, 2), cx.tokens(10, 0, 2)),
            cx.completed("completed"),
          ],
        },
        [FX_PROMPT]: {
          threadId: cx.threadId,
          turnId: cx.turnId,
          messages: [
            liveCall(FX_CALL.id, FX_CALL.tool, FX_CALL.args) as unknown as Record<string, unknown>,
            cx.delta(CODEX_FX_ANSWER),
            cx.usage(cx.tokens(10, 0, 2), cx.tokens(10, 0, 2)),
            cx.completed("completed"),
          ],
        },
        [HISTORY_PROMPT]: {
          threadId: cx.threadId,
          turnId: cx.turnId,
          messages: [
            liveCall(HISTORY_CALL.id, HISTORY_CALL.tool, HISTORY_CALL.args) as unknown as Record<
              string,
              unknown
            >,
            cx.delta(HISTORY_ANSWER),
            cx.usage(cx.tokens(10, 0, 2), cx.tokens(10, 0, 2)),
            cx.completed("completed"),
          ],
        },
      },
      newLog(),
      { delayMs: 1 },
    ),
    bundledCatalog: async () => ({
      models: CODEX_MODELS.map((m) => ({ slug: m.id, tool_mode: "code_mode_only", base_instructions: "x" })),
    }),
    executable: "/nonexistent/codex",
  });
}

describe('"AAPL, 005930 현재가" in both runtimes (#30 completion criterion)', () => {
  it("Claude Code and Codex: real finance tool calls, Friday's close on Saturday, sources, as-of and the disclaimer", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(unwired(claude()));
    runtimes.register(unwired(codex()));
    const { app, f, send } = await start(runtimes);
    const results: Record<string, Awaited<ReturnType<typeof send>>> = {};
    for (const rt of ["claude-code", "codex"]) {
      const c = app.conversations!.create(f.users.owner.id);
      results[rt] = await send(f.cookies.owner, c.id, PROMPT, rt);
    }
    for (const [rt, r] of Object.entries(results)) {
      expect(r.run.status, rt).toBe("done");
      expect(r.run.runtime).toBe(rt);
      // The tools really answered through our MCP server (scripted runtime → adapter's MCP config → our server).
      const outputs = r.parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
      expect(
        outputs.map((o) => o.isError ?? false),
        rt,
      ).toEqual([false, false]);
      const [us, kr] = outputs.map(
        (o) => o.output as Record<string, { value: number; asOf: string; kind: string }>,
      );
      expect(us!.price).toMatchObject({ value: 349.8, asOf: "2026-11-13T16:00:00-05:00", kind: "close" });
      expect(kr!.price).toMatchObject({ value: 206000, asOf: "2026-11-13T15:30:00+09:00", kind: "close" });
      expect(r.note, rt).toMatchObject({
        // #363: the quote's previous close (Thursday's) has its own Yahoo line.
        sources: [
          expect.objectContaining({ label: "Yahoo Finance · 2026-11-13 16:00 ET 종가" }),
          expect.objectContaining({ label: "Yahoo Finance · 2026-11-12 16:00 ET 종가" }),
          expect.objectContaining({ label: "네이버 증권 · 2026-11-13 15:30 KST 종가" }),
        ],
        disclaimer: FINANCE_DISCLAIMER,
      });
    }
    expect(results["claude-code"]!.note!.missing).toEqual([]);
    expect(results.codex!.note!.missing).toEqual(["source", "as_of"]);
  });

  it("#256: Claude Code and Codex — a real fx_usdkrw call alone: the name as stored, the rate's source and as-of, no disclaimer", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(unwired(claude()));
    runtimes.register(unwired(codex()));
    const { app, f, send } = await start(runtimes);
    for (const [rt, missing] of [
      ["claude-code", []],
      ["codex", ["source", "as_of"]],
    ] as const) {
      const c = app.conversations!.create(f.users.owner.id);
      const r = await send(f.cookies.owner, c.id, FX_PROMPT, rt);
      expect(r.run.status, rt).toBe("done");
      expect(r.run.runtime).toBe(rt);
      // The names the real adapters store: Claude's without our prefix (claude.ts strips it), Codex's `item.tool`.
      expect(
        r.parts.flatMap((p) => (p.type === "tool_call" ? [p.name] : [])),
        rt,
      ).toEqual(["fx_usdkrw"]);
      // The tool really answered through our MCP server — its own result has no disclaimer (C6).
      const results = r.parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
      expect(
        results.map((o) => o.isError ?? false),
        rt,
      ).toEqual([false]);
      const out = results[0]!.output as Record<string, unknown>;
      expect(out.rate, rt).toMatchObject({
        value: 1462.35,
        asOf: "2026-11-13T16:59:00-05:00",
        kind: "close",
      });
      expect(out, rt).not.toHaveProperty("disclaimer");
      // #324: the rate in KST, and `previous` with Thursday's own close (C16). Claude's answer quotes the rate the way
      // labels read before #324 ("… 16:59 ET 종가") — the same instant in New York time: no warning (C5).
      expect(r.note, rt).toEqual({
        type: "finance_note",
        sources: [
          expect.objectContaining({ label: FX_LABEL, market: "FX" }),
          expect.objectContaining({ label: FX_PREVIOUS_LABEL, market: "FX" }),
        ],
        missing: [...missing],
        disclaimer: "",
      });
    }
  });

  it(
    "#400 C8 (d): Claude Code and Codex — six months of daily closes: the same note, one line of all 127",
    async () => {
      const runtimes = new RuntimeRegistry();
      runtimes.register(unwired(claude()));
      runtimes.register(unwired(codex()));
      const { app, f, send } = await start(runtimes, Date.parse("2026-12-19T10:00:00+09:00"), [
        sixMonthHistory("2026-12-18T16:00:00-05:00"),
      ]);
      for (const rt of ["claude-code", "codex"]) {
        const c = app.conversations!.create(f.users.owner.id);
        const r = await send(f.cookies.owner, c.id, HISTORY_PROMPT, rt);
        expect(r.run, rt).toMatchObject({ status: "done", runtime: rt });
        expect(r.note, rt).toEqual(HISTORY_NOTE);
      }
    },
    SLOW,
  );

  it("the son (youth, default skills) is not offered the finance tools in either runtime", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(unwired(claude()));
    const { app } = await start(runtimes);
    const son = app.users!.create({
      email: "son@example.com",
      name: "아들",
      role: "member",
      passwordHash: "x",
      youth: true,
    });
    expect(app.mcp!.toolNamesFor(son.id).filter((t) => /^(kr|us|fx|dart|sec)_/.test(t))).toEqual([]);
  });
});
