import crypto from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ArtifactRefPart,
  CitationNotePart,
  CitationRefPart,
  CSRF_HEADER,
  DividerPart,
  FileRefPart,
  FinanceChartSpec,
  FinanceNotePart,
  Message,
  type MessagePart,
  ReasoningPart,
  ResearchPart,
  type Run,
  SharedView,
  TextPart,
  ToolCallPart,
  ToolResultPart,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { z } from "zod";
import { buildApp } from "../src/app.js";
import { checkStructured } from "../src/artifacts/store.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import type { FinanceWorker } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, type FakeScript } from "../src/runtime/fake.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * The chart's indicators under the run manager (#402): a stop while the prices are being read, the stored chart on
 * every surface, and adding an indicator to the chart of the answer before. The calculation and the drawing are in `finance-chart.test.ts`. No network: the finance
 * tools' URLs are answered by the synthetic histories of `fake-finance.ts`, asked on a Saturday.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");

async function start(runtimes: RuntimeRegistry, o: { worker?: FinanceWorker; graceMs?: number } = {}) {
  const app = await buildApp(loadConfig({ NODE_ENV: "test", PUBLIC_LINKS_ENABLED: "1" }), {
    db: createTestDb(),
    logger: false,
    runtimes,
    runs: { flushMs: 0, ...(o.graceMs ? { interruptGraceMs: o.graceMs } : {}) },
    mcp: {
      skills: [SELFTEST_SKILL],
      egress: () => ({
        endpoint: async () => ({ port: 9, url: "http://127.0.0.1:9", close: async () => {} }),
        close: async () => {},
      }),
      finance: { worker: o.worker ?? fixtureFinanceWorker(() => SATURDAY), now: () => SATURDAY },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  const headers = (cookie: string) => ({
    host: "localhost:3000",
    cookie,
    origin: "http://localhost:3000",
    [CSRF_HEADER]: "1",
    "content-type": "application/json",
  });
  const send = async (cookie: string, conversationId: string, text: string) => {
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${conversationId}/messages`,
      headers: headers(cookie),
      payload: { text },
    });
    expect(res.statusCode, res.body).toBe(201);
    return waitRun(app, (res.json() as { run: Run }).run.id);
  };
  return { app, f, send, headers };
}

async function waitRun(app: App, id: string) {
  for (let i = 0; i < 1000; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null) {
      const parts = app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
      return { run: r, parts, note: parts.find((p): p is FinanceNotePart => p.type === "finance_note") };
    }
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

describe("a stopped run asks no provider and stores nothing more (#402 C16)", () => {
  /**
   * The synthetic answers behind the real worker's approval protocol (worker.mjs `fetchRaw`, `approve`): a job stops
   * before each send and hands the request back; the job that resumes it sends that one request. `held` names the one
   * request that waits until the test lets it go — as a provider that answers slowly.
   */
  function approvingWorker(held: (url: string) => boolean) {
    const sent: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let reached!: () => void;
    const waiting = new Promise<void>((r) => (reached = r));
    const answer = fixtureFinanceWorker(() => SATURDAY);
    const worker: FinanceWorker = async (job, proxy) => {
      const pauseAt = (step: number) => {
        const url = job.steps[step]!.url;
        return {
          reason: "send",
          step,
          url,
          request: { url, target: new URL(url).pathname, headers: {} },
          jar: [],
          vars: [],
          seen: [],
        };
      };
      if (!job.resume?.approved) return { ok: true, responses: [], pause: pauseAt(0) } as never;
      const url = job.steps[0]!.url;
      sent.push(url);
      if (held(url)) {
        reached();
        await gate;
      }
      const r = await answer({ ...job, steps: [job.steps[0]!] }, proxy);
      if (!r.ok) return r;
      return { ...r, ...(job.steps.length > 1 ? { pause: pauseAt(1) } : {}) } as never;
    };
    return { worker, sent, release, waiting };
  }
  async function stopWhile(input: Record<string, unknown>, held: (url: string) => boolean, graceMs = 50) {
    const w = approvingWorker(held);
    const runtimes = new RuntimeRegistry();
    runtimes.register(
      new FakeRuntime({ runTools: true, script: () => [{ call: "finance_chart", input }, { text: "끝." }] }),
    );
    const { app, f, headers } = await start(runtimes, { worker: w.worker, graceMs });
    const c = app.conversations!.create(f.users.owner.id);
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/messages`,
      headers: headers(f.cookies.owner),
      payload: { text: "차트" },
    });
    const { run } = res.json() as { run: Run };
    await w.waiting;
    await app.runs!.interrupt(run.id);
    const r = await waitRun(app, run.id); // the grace is over: the run ended without the tool
    expect(r.run.status).toBe("interrupted");
    const before = [...w.sent];
    w.release();
    // The call is over once its process slot is free.
    await vi.waitFor(() => expect((app.mcp! as unknown as { active: number }).active).toBe(0));
    await new Promise((res) => setTimeout(res, 50));
    return {
      before,
      after: w.sent.slice(before.length),
      artifacts: app.artifacts!.list(c.id).length,
      pairs: app.artifacts!.financePairs(run.id).length,
      parts: r.parts.filter((p) => p.type === "table").length,
      failures: app.errors!.recent({ limit: 50 }).map((e) => e.code),
    };
  }

  const NOTHING = { after: [], artifacts: 0, pairs: 0, parts: 0, failures: [] };
  const RSI = { indicators: ["rsi14"] };

  it("the first Korean price page held, stopped, let go after the 3 s grace: no new request, nothing stored", async () => {
    const r = await stopWhile({ symbols: ["005930"], range: "1y" }, (u) => u.includes("/price"), 3000);
    expect(r.before).toHaveLength(1);
    expect(r).toMatchObject(NOTHING);
  }, 20_000);

  // Every later request of an RSI chart: the history before it, the trade check, the second US history, the rate. The
  // last two hold the very last request: nothing more to send, and what came is not stored — the trade check is
  // optional (its history would still be a success), the rate is not.
  it.each([
    [{ symbols: ["005930"], ...RSI }, "page=1", 1],
    [{ symbols: ["005930"], currency: "USD", ...RSI }, "page=6", 6],
    [{ symbols: ["AAPL"], currency: "KRW", ...RSI }, "range=6mo", 1],
    [{ symbols: ["AAPL"], currency: "KRW", ...RSI }, "range=2y", 2],
    [{ symbols: ["005930"], ...RSI }, "/basic", 7],
    [{ symbols: ["AAPL"], currency: "KRW", ...RSI }, "KRW%3DX", 3],
  ])("%j stopped while %s is on its way (request %i): nothing after it", async (input, held, before) => {
    const r = await stopWhile(input, (u) => u.includes(held));
    expect(r.before).toHaveLength(before);
    expect(r).toMatchObject(NOTHING);
  });

  it("stopped after the pair was stored: the answer has the table and its chart once", async () => {
    const runtimes = new RuntimeRegistry();
    runtimes.register(
      new FakeRuntime({
        runTools: true,
        script: () => [
          { call: "finance_chart", input: { symbols: ["AAPL"], range: "1mo", ...RSI } },
          { delayMs: 60_000 },
        ],
      }),
    );
    const { app, f, headers } = await start(runtimes, { graceMs: 50 });
    const c = app.conversations!.create(f.users.owner.id);
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/messages`,
      headers: headers(f.cookies.owner),
      payload: { text: "차트" },
    });
    const { run } = res.json() as { run: Run };
    await vi.waitFor(() => expect(app.artifacts!.financePairs(run.id)).toHaveLength(1), 5000);
    await app.runs!.interrupt(run.id);
    const r = await waitRun(app, run.id);
    expect(r.run.status).toBe("interrupted");
    const tables = r.parts.flatMap((p) => (p.type === "table" ? [p] : []));
    expect(tables).toHaveLength(1);
    expect(tables[0]!.chart).toBeDefined();
    expect(app.artifacts!.list(c.id)).toHaveLength(2);
  });
});

/** A finance chart as a web build from before #402 reads it (`ChartSpec` then: no `panes`, strict). */
const label402 = (max: number) => z.string().max(max);
const BeforeSeries = z.strictObject({
  name: label402(100),
  values: z.array(z.number().finite().nullable()).max(500),
  ohlc: z
    .array(z.tuple([z.number(), z.number(), z.number(), z.number()]).nullable())
    .max(500)
    .optional(),
  volume: z.array(z.number().int().nonnegative().nullable()).max(500).optional(),
  asOf: z.array(label402(100).nullable()).max(500).optional(),
});
const BeforeChartSpec = z.strictObject({
  type: z.enum(["bar", "line", "candle"]),
  title: label402(200).optional(),
  xLabel: label402(100).optional(),
  yLabel: label402(100).optional(),
  unit: label402(20).optional(),
  labels: z.array(label402(100)).min(1).max(500),
  series: z.array(BeforeSeries).min(1).max(10),
  seriesLabel: label402(40).optional(),
  views: z
    .array(
      z.strictObject({
        label: label402(40).min(1),
        yLabel: label402(100).optional(),
        unit: label402(20).optional(),
        series: z.array(BeforeSeries).min(1).max(10),
      }),
    )
    .max(4)
    .optional(),
  sources: z.array(label402(200)).max(12).optional(),
  notes: z.array(label402(300)).max(12).optional(),
});
/** A finance chart as #402's first PR reads it: that, and the RSI panel. No lines over the price. */
const FirstRsiChartSpec = BeforeChartSpec.extend({
  panes: z
    .array(
      z.strictObject({
        kind: z.literal("rsi"),
        label: label402(40).min(1),
        series: z
          .array(
            z.strictObject({
              name: label402(100),
              values: z.array(z.number().min(0).max(100).nullable()).max(500),
              asOf: z.array(label402(100).nullable()).max(500).optional(),
            }),
          )
          .min(1)
          .max(10),
      }),
    )
    .min(1)
    .max(1)
    .optional(),
});
/** That build's table part (strict here, so a field it does not know fails the test instead of being dropped). */
const BeforeTablePart = z.strictObject({
  type: z.literal("table"),
  columns: z.array(z.strictObject({ key: z.string(), label: z.string() })),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
  artifactId: z.string().optional(),
  artifactVersion: z.number().optional(),
  chart: z.strictObject({ artifactId: z.string(), version: z.number() }).optional(),
});
/**
 * That build's whole `Message` and `SharedView` — what an open tab parses the message list and the shared view with.
 * #402 changed none of the other parts, so they are the current ones (as in `finance-runs.test.ts`, #324).
 */
const BeforeMessage = Message.extend({
  parts: z.array(
    z.discriminatedUnion("type", [
      TextPart,
      ToolCallPart,
      ToolResultPart,
      CitationRefPart,
      ArtifactRefPart,
      FileRefPart,
      BeforeTablePart,
      DividerPart,
      FinanceNotePart,
      CitationNotePart,
      ResearchPart,
      ReasoningPart,
    ]),
  ),
});
const BeforeSharedView = SharedView.extend({ messages: z.array(BeforeMessage) });

describe("four indicators on every surface (#402 C6, C7, C14)", { timeout: 20_000 }, () => {
  async function asked() {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({ runTools: true }));
    const s = await start(runtimes);
    const c = s.app.conversations!.create(s.f.users.owner.id);
    const r = await s.send(s.f.cookies.owner, c.id, "AAPL 6개월 봉 차트 원화 기준에 이동평균과 RSI");
    expect(r.run.status).toBe("done");
    const tables = r.parts.flatMap((p) => (p.type === "table" ? [p] : []));
    expect(tables).toHaveLength(1);
    const get = (who: "owner" | "shared", url: string) =>
      s.app.inject({ url, headers: { host: "localhost:3000", cookie: s.f.cookies[who] } });
    const post = (
      who: "owner" | "shared",
      url: string,
      payload: object = {},
      method: "POST" | "DELETE" = "POST",
    ) => s.app.inject({ method, url, headers: s.headers(s.f.cookies[who]), payload });
    return { ...s, c, r, part: tables[0]!, get, post };
  }
  const AVERAGES = ["20일 이동평균", "50일 이동평균", "200일 이동평균"];
  const all = (html: string) => {
    expect(html).toContain('<rect class="candle"');
    for (const name of AVERAGES) expect(html).toContain(`>${name}</text>`); // the legend
    expect(html).toMatch(/class="line overlay" points="\d/);
    expect(html).toContain('class="line rsi" points="');
    expect(html).toContain(">RSI(14)</text>");
  };

  it("the original, the public link, a share, a fork copy, the SVG and the CSV all have the four; a revoke takes it back", async () => {
    const { app, c, part, get, post } = await asked();
    const chart = part.chart!;
    const raw = `/a/${chart.artifactId}/v/${chart.version}/raw`;
    all((await get("owner", raw)).body);
    all((await get("owner", raw.replace("/raw", "/download"))).body);
    const csv = (await get("owner", `/a/${part.artifactId}/v/1/download`)).body.split("\r\n");
    const columns = AVERAGES.flatMap((name) => [name, `${name}(KRW)`]).concat("RSI(14)", "출처", "기준 시각");
    expect(csv[0]!.split(",").slice(-columns.length)).toEqual(columns);
    expect(csv.at(-2)).toMatch(/(,\d+(\.\d+)?){7},Yahoo Finance,/);

    // A live share: the viewer reads the same page, until it is revoked.
    expect((await get("shared", raw)).statusCode).toBe(403);
    const shared = await post("owner", `/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(shared.statusCode, shared.body).toBe(201);
    const { id } = shared.json() as { id: string };
    all((await get("shared", raw)).body);
    // What an earlier build reads of the message list and the shared view: all of it, the table part it knows.
    const readBefore = (messages: z.infer<typeof BeforeMessage>[]) => {
      const tables = messages.flatMap((m) => m.parts).filter((p) => p.type === "table");
      expect(tables).toHaveLength(1);
      expect(tables[0]!.columns.map((x) => x.label)).toContain("RSI(14)");
      expect(tables[0]!.chart).toEqual(chart);
    };
    const list = (await get("owner", `/api/conversations/${c.id}/messages`)).json() as { items: unknown };
    readBefore(z.array(BeforeMessage).parse(list.items));
    readBefore(BeforeSharedView.parse((await get("shared", `/api/shares/${id}/view`)).json()).messages);
    // A fork: its own copies, the panel with them, no id of the original.
    const fork = await post("shared", `/api/shares/${id}/fork`);
    expect(fork.statusCode, fork.body).toBe(201);
    const copyId = (fork.json() as { conversation: { id: string } }).conversation.id;
    const copy = app
      .conversations!.messages(copyId, { limit: 50 })
      .flatMap((m) => m.parts as MessagePart[])
      .find((p) => p.type === "table");
    if (copy?.type !== "table") throw new Error("no table in the copy");
    expect(copy.chart!.artifactId).not.toBe(chart.artifactId);
    expect(JSON.stringify(copy)).not.toContain(part.artifactId!);
    all((await get("shared", `/a/${copy.chart!.artifactId}/v/${copy.chart!.version}/raw`)).body);
    expect((await post("owner", `/api/shares/${id}`, {}, "DELETE")).statusCode).toBeLessThan(300);
    expect((await get("shared", raw)).statusCode).toBe(403);
    expect((await get("shared", `/api/artifacts/${chart.artifactId}/versions/1`)).statusCode).toBe(403);

    // A public link of the chart.
    const link = await post("owner", `/api/artifacts/${chart.artifactId}/public-links`, {
      version: 1,
      expiresInDays: 7,
    });
    expect(link.statusCode, link.body).toBe(201);
    const { path: open } = link.json() as { path: string };
    all((await app.inject({ url: `${open}/raw`, headers: { host: "localhost:3000" } })).body);
  });

  it("C6, C7: a snapshot share has the four and is read by an earlier build; a later answer is not in it", async () => {
    const { f, c, r, part, send, get, post } = await asked();
    const chart = part.chart!;
    const raw = `/a/${chart.artifactId}/v/${chart.version}/raw`;
    const shared = await post("owner", `/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "snapshot",
      boundaryMessageId: r.run.assistantMessageId,
    });
    expect(shared.statusCode, shared.body).toBe(201);
    const { id } = shared.json() as { id: string };
    const later = await send(f.cookies.owner, c.id, "AAPL 3개월 RSI 차트");
    const other = later.parts.find((p) => p.type === "table");
    if (other?.type !== "table") throw new Error("no table");
    const view = await get("shared", `/api/shares/${id}/view`);
    expect(view.statusCode, view.body).toBe(200);
    const tables = BeforeSharedView.parse(view.json())
      .messages.flatMap((m) => m.parts)
      .filter((p) => p.type === "table");
    expect(tables).toHaveLength(1);
    expect(tables[0]!.chart).toEqual(chart);
    expect(tables[0]!.columns.map((x) => x.label)).toEqual(expect.arrayContaining([...AVERAGES, "RSI(14)"]));
    all((await get("shared", raw)).body);
    expect((await get("shared", `/a/${other.chart!.artifactId}/v/1/raw`)).statusCode).toBe(403);
    expect((await post("owner", `/api/shares/${id}`, {}, "DELETE")).statusCode).toBeLessThan(300);
    expect((await get("shared", raw)).statusCode).toBe(403);
  });

  it("C7: an earlier build does not read what it does not know as a cut chart — its schema refuses the whole chart", async () => {
    const { app, part, send, f, c } = await asked();
    const content = app.artifacts!.version(part.chart!.artifactId, 1)!.content;
    expect(FinanceChartSpec.safeParse(JSON.parse(content)).success).toBe(true);
    expect(BeforeChartSpec.safeParse(JSON.parse(content)).success).toBe(false);
    expect(FirstRsiChartSpec.safeParse(JSON.parse(content)).success).toBe(false);
    // An RSI chart is still read by the build that first drew one, and by nothing before it.
    const rsi = await send(f.cookies.owner, c.id, "AAPL 6개월 RSI 차트");
    const q = rsi.parts.find((x) => x.type === "table");
    if (q?.type !== "table") throw new Error("no table");
    const first = JSON.parse(app.artifacts!.version(q.chart!.artifactId, 1)!.content) as unknown;
    expect(FirstRsiChartSpec.safeParse(first).success).toBe(true);
    expect(BeforeChartSpec.safeParse(first).success).toBe(false);
    // The control: that schema reads a chart without an indicator.
    const plain = await send(f.cookies.owner, c.id, "AAPL 6개월 차트");
    const p = plain.parts.find((x) => x.type === "table");
    if (p?.type !== "table") throw new Error("no table");
    const before = app.artifacts!.version(p.chart!.artifactId, 1)!.content;
    expect(BeforeChartSpec.safeParse(JSON.parse(before)).success).toBe(true);
  });

  it("a known secret found in the chart later is masked and the chart is still read, its indicators too (P4)", async () => {
    const { app, part, get } = await asked();
    const id = part.chart!.artifactId;
    const spec = FinanceChartSpec.parse(JSON.parse(app.artifacts!.version(id, 1)!.content));
    const secret = spec.sources![0]!;
    knownSecrets.add(secret);
    try {
      const res = await get("owner", `/api/artifacts/${id}/versions/1`);
      expect(res.statusCode).toBe(200); // not 409: the masked content is checked with the panel's own schema
      expect(res.body).not.toContain(secret);
      const masked = FinanceChartSpec.parse(JSON.parse((res.json() as { content: string }).content));
      expect(masked.panes).toEqual(spec.panes);
      expect(masked.overlays).toEqual(spec.overlays);
      expect(masked.views).toEqual(spec.views);
      const page = await get("owner", `/a/${id}/v/1/raw`);
      expect(page.statusCode).toBe(200);
      all(page.body);
      expect(page.body).not.toContain(secret);
    } finally {
      knownSecrets.remove(secret);
    }
    // A masked number is null (`scrubContent`): a panel with one is a gap, not an unreadable chart.
    const pane = spec.panes![0]!;
    const gap = JSON.stringify({
      ...spec,
      panes: [{ ...pane, series: [{ ...pane.series[0]!, values: pane.series[0]!.values.map(() => null) }] }],
      overlays: spec.overlays!.map((o) => ({ ...o, values: o.values.map(() => null) })),
    });
    expect(checkStructured("chart", gap)).toBe(gap);
  });

  it("C14, C5, C15: no permission, an unsupported request or a failing provider stores nothing", async () => {
    let status = 200;
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const { app, f } = await start(new RuntimeRegistry(), {
      worker: async (job, proxy) =>
        status === 200
          ? fixture(job, proxy)
          : { ok: true, responses: [{ status, contentType: "application/json", body: "{}" }] },
    });
    const host = (
      app.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const kid = app.users!.create({
      email: "kid402@example.com",
      name: "청소년",
      role: "member",
      passwordHash: "x",
      youth: true,
    });
    const call = async (userId: string, input: object) => {
      const c = app.conversations!.create(userId);
      const scope = { userId, conversationId: c.id, runId: crypto.randomUUID() };
      const r = (await host.runTool("finance_chart", { ...FOUR, ...input }, scope)) as {
        ok: boolean;
        code?: string;
      };
      expect(app.artifacts!.list(c.id)).toHaveLength(r.ok ? 2 : 0);
      expect(app.artifacts!.financePairs(scope.runId)).toHaveLength(r.ok ? 1 : 0);
      return r.code ?? "ok";
    };
    const FOUR = { chart: "candle", indicators: ["sma20", "sma50", "sma200", "rsi14"] };
    const owner = f.users.owner.id;
    expect(await call(kid.id, { symbols: ["AAPL"] })).toBe("finance_not_allowed");
    app.users!.setSkills(kid.id, ["us-stock-skill"]);
    expect(await call(kid.id, { symbols: ["005930"] })).toBe("finance_not_allowed");
    expect(await call(kid.id, { symbols: ["AAPL"] })).toBe("ok");
    expect(await call(owner, { symbols: ["AAPL", "NVDA"], chart: "compare" })).toBe("finance_bad_input");
    expect(await call(owner, { symbols: ["AAPL"], indicators: ["sma60"] })).toBe("finance_bad_input");
    // Not a public input: a model cannot ask for the longer history.
    expect(await call(owner, { symbols: ["AAPL"], historyRows: 520 })).toBe("finance_bad_input");
    status = 500;
    expect(await call(owner, { symbols: ["005930"] })).toBe("finance_http_error");
    const c = app.conversations!.create(owner);
    const scope = { userId: owner, conversationId: c.id, runId: crypto.randomUUID() };
    expect(await host.runTool("us_history", { symbol: "AAPL", historyRows: 520 }, scope)).toEqual({
      ok: false,
      code: "finance_bad_input",
    });
  });

  it("C3, C15: a Korean price page that fails, whichever it is, stores no table, chart or pair", async () => {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    type Page = { status: number; contentType: string; body: string };
    let change: (page: Page, n: number) => Page = (p) => p;
    const { app, f } = await start(new RuntimeRegistry(), {
      worker: async (job, proxy) => {
        const r = (await fixture(job, proxy)) as unknown as { responses: Page[] };
        const responses = r.responses.map((p, k) => {
          const n = /&page=(\d+)$/.exec(job.steps[k]!.url)?.[1];
          return n ? change(p, Number(n)) : p;
        });
        return { ...r, responses } as never;
      },
    });
    const host = (
      app.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const stored = async () => {
      const c = app.conversations!.create(f.users.owner.id);
      const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
      const input = { symbols: ["005930"], range: "1mo", chart: "candle", indicators: ["sma200", "rsi14"] };
      const r = (await host.runTool("finance_chart", input, scope)) as { ok: boolean; code?: string };
      return [
        r.code ?? "ok",
        app.artifacts!.list(c.id).length,
        app.artifacts!.financePairs(scope.runId).length,
      ];
    };
    const cut = (p: Page, rows: number) => ({
      ...p,
      body: JSON.stringify((JSON.parse(p.body) as unknown[]).slice(0, rows)),
    });
    const http = (p: Page) => ({ ...p, status: 500, body: "{}" });
    const html = (p: Page) => ({ ...p, body: "<html>" });
    for (const [bad, code] of [
      [http, "finance_http_error"],
      [html, "finance_bad_response"],
    ] as const) {
      change = (p, n) => (n === 1 ? cut(p, 59) : bad(p)); // a short first page, everything after it failing
      expect(await stored()).toEqual([code, 0, 0]);
      change = (p, n) => (n === 3 ? cut(p, 59) : n === 4 ? bad(p) : p); // only the last one, after a short page
      expect(await stored()).toEqual([code, 0, 0]);
      change = (p, n) => (n === 4 ? bad(p) : p); // only the last one, after full pages
      expect(await stored()).toEqual([code, 0, 0]);
    }
    change = (p, n) => cut(p, n === 1 ? 30 : 0); // a short history, then empty pages
    expect(await stored()).toEqual(["ok", 2, 1]);
  });

  it("C10: only a call that asked for indicators gets its sentence in `shown`", async () => {
    const { r, send, f, c } = await asked();
    const shown = (parts: MessagePart[]) =>
      parts.flatMap((p) => (p.type === "tool_result" ? [(p.output as { shown: string }).shown] : []))[0]!;
    const plain = shown((await send(f.cookies.owner, c.id, "AAPL 6개월 차트")).parts);
    expect(plain).not.toMatch(/RSI|moving average/);
    expect(shown(r.parts).startsWith(plain)).toBe(true);
    expect(shown(r.parts)).toContain("do not compute or draw them again");
  });
});

describe("adding an indicator to the chart of the answer before (#402 C20)", { timeout: 20_000 }, () => {
  const ASK = "어느 차트에 더할지 알 수 없어요. 종목과 기간을 알려 주세요.";
  const CANNOT = "아직 그릴 수 없는 지표예요. 차트에는 20일·50일·200일 이동평균과 RSI(14)만 그릴 수 있어요.";
  const ONE = "지표는 한 종목의 가격 선이나 봉 차트에만 그릴 수 있어요.";
  async function talk(o: { worker?: FinanceWorker; script?: FakeScript } = {}) {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({ runTools: true, ...(o.script ? { script: o.script } : {}) }));
    const s = await start(runtimes, o.worker ? { worker: o.worker } : {});
    const c = s.app.conversations!.create(s.f.users.owner.id);
    const stored = (id: string) => s.app.artifacts!.version(id, 1)!.content;
    return {
      stored,
      say: async (text: string) => {
        const r = await s.send(s.f.cookies.owner, c.id, text);
        expect(r.run.status).toBe("done");
        const charts = r.parts.flatMap((p) => (p.type === "table" && p.chart ? [p.chart.artifactId] : []));
        return {
          calls: r.parts.flatMap((p) => (p.type === "tool_call" ? [p.input] : [])),
          pairs: s.app.artifacts!.financePairs(r.run.id).length,
          charts,
          text: r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""),
        };
      },
    };
  }

  it("the last chart's symbol, range, kind, basis and indicators, and the new one: one call, one chart; the earlier chart stays", async () => {
    const { say, stored } = await talk();
    await say("NVDA 3개월 차트"); // another chart further back
    const before = await say("AAPL 1개월 RSI 봉 차트 원화 기준");
    const content = stored(before.charts[0]!);
    const r = await say("20일 이동평균도 추가해줘");
    const input = { symbols: ["AAPL"], chart: "candle", range: "1mo", currency: "KRW" };
    expect(r.calls).toEqual([{ ...input, indicators: ["rsi14", "sma20"] }]);
    expect([r.pairs, r.charts.length]).toEqual([1, 1]);
    const [old, spec] = [content, stored(r.charts[0]!)].map((x) => FinanceChartSpec.parse(JSON.parse(x)));
    expect(spec!.title).toBe("AAPL 1개월 캔들·이동평균·RSI");
    expect(spec!.overlays!.map((o) => o.name)).toEqual(["20일 이동평균"]);
    expect([spec!.labels, spec!.series, spec!.panes]).toEqual([old!.labels, old!.series, old!.panes]);
    expect(stored(before.charts[0]!)).toBe(content);
    // On to the next: the chart just made is the last one now, and one it already has is not asked twice.
    expect((await say("200일선이랑 RSI도 추가해줘")).calls).toEqual([
      { ...input, indicators: ["rsi14", "sma20", "sma200"] },
    ]);
  });

  it("no chart, a failed one or two of them in the answer just before: no call, and it asks which", async () => {
    let fail = false;
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const chart = (symbol: string) => ({
      call: "finance_chart",
      input: { symbols: [symbol], chart: "line", range: "1mo" },
    });
    const { say } = await talk({
      worker: async (job, proxy) =>
        fail
          ? { ok: true, responses: [{ status: 500, contentType: "application/json", body: "{}" }] }
          : fixture(job, proxy),
      script: (input, memory, last) =>
        input.text === "둘" ? [chart("AAPL"), chart("NVDA")] : defaultScript(input, memory, last),
    });
    const asks = async (why: string) => {
      const r = await say("이동평균도 추가해줘");
      expect([r.calls, r.charts, r.text], why).toEqual([[], [], ASK]);
    };
    await asks("a new conversation");
    expect((await say("AAPL 1개월 차트")).charts).toHaveLength(1);
    await say("고마워");
    await asks("an answer without a chart after one with it");
    expect((await say("AAPL 1개월 차트")).charts).toHaveLength(1);
    fail = true;
    expect((await say("AAPL 1개월 차트")).charts).toHaveLength(0);
    fail = false;
    await asks("the last chart failed");
    expect((await say("둘")).charts).toHaveLength(2);
    await asks("two charts");
    expect((await say("AAPL, NVDA 1개월 비교 차트")).charts).toHaveLength(1);
    await asks("a comparison takes no indicator");
  });

  it("another range or an average that is not drawn: nothing of the last chart is drawn with it", async () => {
    const { say } = await talk();
    const nothing = async (text: string, answer: string) => {
      expect((await say("AAPL 3개월 RSI 봉 차트")).charts).toHaveLength(1);
      const r = await say(text);
      expect([r.calls, r.pairs, r.text], text).toEqual([[], 0, answer]);
    };
    await nothing("1년으로 바꿔서 20일선도 추가해줘", ASK);
    await nothing("60일선도 추가해줘", CANNOT);
    await nothing("AAPL 3개월 RSI 차트에 60일 이동평균", CANNOT);
  });

  it("a chart that named no kind or range is kept with the server's own: line, 6 months", async () => {
    const inputs: Record<string, object> = {
      하나: { symbols: ["AAPL"], indicators: ["rsi14"] },
      "여러 선": { symbols: ["AAPL", "NVDA"], chart: "line", range: "1mo" },
      "여러 기본": { symbols: ["AAPL", "NVDA"], range: "1mo" },
    };
    const { say, stored } = await talk({
      script: (input, memory, last) =>
        inputs[input.text]
          ? [{ call: "finance_chart", input: inputs[input.text] as Record<string, unknown> }]
          : defaultScript(input, memory, last),
    });
    const before = await say("하나");
    const r = await say("20일선만 추가해줘");
    expect(r.calls).toEqual([
      { symbols: ["AAPL"], chart: "line", range: "6mo", indicators: ["rsi14", "sma20"] },
    ]);
    const [old, spec] = [before, r].map((x) => FinanceChartSpec.parse(JSON.parse(stored(x.charts[0]!))));
    expect([spec!.labels, spec!.series, spec!.panes]).toEqual([old!.labels, old!.series, old!.panes]);
    for (const several of ["여러 선", "여러 기본"]) {
      expect((await say(several)).charts, several).toHaveLength(1);
      const none = await say("20일선만 추가해줘");
      expect([none.calls, none.text], several).toEqual([[], ASK]);
    }
  });

  const LAST = { symbols: ["AAPL"], chart: "candle", range: "3mo", indicators: ["rsi14"] } as const;
  const said = (text: string, last: object | undefined = LAST) => {
    const steps = defaultScript({ text } as Parameters<FakeScript>[0], [], last as Parameters<FakeScript>[2]);
    const calls = steps.flatMap((s) => ("call" in s ? [s.input] : []));
    return calls.length ? calls : steps.flatMap((s) => ("text" in s ? [s.text] : [])).join("");
  };
  const added = (...more: string[]) => [{ ...LAST, indicators: ["rsi14", ...more] }];
  it.each<[string, unknown]>([
    // It names what that chart has, or nothing but the indicators: added to it.
    ["20일선도 추가해 주세요.", added("sma20")],
    ["이동평균선도 추가해줘", added("sma20", "sma50", "sma200")],
    ["RSI(14)랑 20·50일선 추가해줘", added("sma20", "sma50")],
    ["앞 AAPL 3개월 봉 차트에 달러 기준 200일선도 추가해줘", added("sma200")],
    ["3개월로 바꿔서 50일 이동평균선 추가해줘", added("sma50")],
    // Another range, kind, basis or symbol, without the symbol of the new request: asked.
    ["1년으로 바꿔서 20일선도 추가해줘", ASK],
    ["12개월 20일선도 추가해줘", ASK],
    ["5년으로 바꿔서 20일선도 추가해줘", ASK],
    ["3개월 1년 20일선도 추가해줘", ASK],
    ["선 차트로 바꿔서 20일선도 추가해줘", ASK],
    ["비교 차트에 20일선도 추가해줘", ASK],
    ["원화 기준으로 바꿔서 20일선도 추가해줘", ASK],
    // Words that are not read: not guessed at.
    ["올해로 바꿔서 20일선도 추가해줘", ASK],
    ["RSI 빼고 20일선만 추가해줘", ASK],
    ["삼성전자에도 20일선 추가해줘", ASK],
    ["AAPL RSI 빼고 20일선만 추가해줘", ASK],
    ["NVDA 5년 20일선도 추가해줘", ASK],
    // A new request with its symbol: nothing of that chart is taken over.
    ["NVDA 20일선도 추가해줘", [{ symbols: ["NVDA"], chart: "line", range: "6mo", indicators: ["sma20"] }]],
    [
      "AAPL 1년으로 바꿔서 20일선도 추가해줘",
      [{ symbols: ["AAPL"], chart: "line", range: "1y", indicators: ["sma20"] }],
    ],
    ["AAPL이랑 NVDA에 20일선 추가해줘", ONE],
    ["AAPL, NVDA 3개월 RSI 비교 차트", ONE],
    // Indicators that are not drawn yet: said, whatever else is named.
    ["20일선이랑 60일선도 추가해줘", CANNOT],
    ["20주 이동평균도 추가해줘", CANNOT],
    ["RSI(9)도 추가해줘", CANNOT],
    ["MACD도 추가해줘", CANNOT],
    ["볼린저 밴드랑 20일선도 추가해줘", CANNOT],
    ["AAPL 3개월 5·20일선 봉 차트", CANNOT],
    ["AAPL 3개월 MACD 차트", CANNOT],
  ])("%s", (text, expected) => {
    expect(said(text)).toEqual(expected);
  });

  it("the basis of a chart that named none is its market's own", () => {
    const kr = { symbols: ["005930"], chart: "line", range: "6mo" };
    expect(said("원화 기준 20일선도 추가해줘", kr)).toEqual([{ ...kr, indicators: ["sma20"] }]);
    expect(said("달러 기준 20일선도 추가해줘", kr)).toBe(ASK);
    expect(said("원화 기준 20일선도 추가해줘", { ...LAST, currency: "KRW" })).toEqual([
      { ...LAST, currency: "KRW", indicators: ["rsi14", "sma20"] },
    ]);
  });
});
