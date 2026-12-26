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
import { buildFinanceArtifacts } from "../src/finance/chart.js";
import type { FinanceWorker } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, releaseGate, type FakeScript } from "../src/runtime/fake.js";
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

async function start(
  runtimes: RuntimeRegistry,
  o: { worker?: FinanceWorker; graceMs?: number; now?: () => number } = {},
) {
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
      finance: {
        worker: o.worker ?? fixtureFinanceWorker(() => SATURDAY),
        now: o.now ?? (() => SATURDAY),
      },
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
    // A comparison (C17): in the second symbol, and the very last request again.
    [{ symbols: ["005930", "AAPL"], ...RSI }, "range=2y", 9],
    [{ symbols: ["005930", "AAPL"], ...RSI }, "KRW%3DX", 10],
  ])("%j stopped while %s is on its way (request %i): nothing after it", async (input, held, before) => {
    const r = await stopWhile(input, (u) => u.includes(held));
    expect(r.before).toHaveLength(before);
    expect(r).toMatchObject(NOTHING);
  });

  it.each([[["AAPL"]], [["AAPL", "005930"]]])(
    "%j stopped after the pair was stored: the answer has the table and its chart once",
    async (symbols) => {
      const runtimes = new RuntimeRegistry();
      runtimes.register(
        new FakeRuntime({
          runTools: true,
          script: () => [
            { call: "finance_chart", input: { symbols, range: "1mo", ...RSI } },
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
    },
  );

  it("C6: a comparison that takes longer than the model waits, no symbol over its own time: stored, and in the answer of a run still going", async () => {
    // A clock of its own: every request takes 5 seconds, so five stocks take more than a minute (Codex waits
    // 60 seconds for a tool) and none of them the 60 seconds a tool call has.
    let clock = SATURDAY;
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const gate = `late-${crypto.randomUUID()}`;
    const runtimes = new RuntimeRegistry();
    runtimes.register(
      new FakeRuntime({
        runTools: true,
        script: () => [{ text: "차트가 늦어요. " }, { gate }, { text: "끝." }],
      }),
    );
    const { app, f, headers } = await start(runtimes, {
      now: () => clock,
      worker: async (job, proxy) => {
        clock += 5_000 * job.steps.length;
        return fixture(job, proxy);
      },
    });
    const c = app.conversations!.create(f.users.owner.id);
    const res = await app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/messages`,
      headers: headers(f.cookies.owner),
      payload: { text: "차트" },
    });
    const { run } = res.json() as { run: Run };
    const host = (
      app.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    // The tool's call as the runtime's client leaves it behind: the model has gone on without its result.
    const r = (await host.runTool(
      "finance_chart",
      { symbols: ["005930", "000660", "005380", "AAPL", "NVDA"], range: "1mo", ...RSI },
      { userId: f.users.owner.id, conversationId: c.id, runId: run.id },
    )) as { ok: boolean };
    expect(r.ok).toBe(true);
    expect(clock - SATURDAY).toBe(20 * 5_000);
    releaseGate(gate);
    const done = await waitRun(app, run.id);
    expect(done.run.status).toBe("done");
    expect(app.artifacts!.financePairs(run.id)).toHaveLength(1);
    const tables = done.parts.flatMap((p) => (p.type === "table" ? [p] : []));
    expect(tables).toHaveLength(1);
    expect(tables[0]!.chart).toBeDefined();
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
/** A finance chart as #402's second PR and its buttons read it: that, and the lines over the price. */
const beforeOverlays = z
  .array(
    z.strictObject({
      name: label402(40).min(1),
      style: z.enum(["solid", "dash", "dot"]),
      values: z.array(z.number().finite().nullable()).max(500),
    }),
  )
  .min(1)
  .max(10)
  .optional();
const SecondChartSpec = FirstRsiChartSpec.extend({
  overlays: beforeOverlays,
  views: z
    .array(BeforeChartSpec.shape.views.unwrap().element.extend({ overlays: beforeOverlays }))
    .max(4)
    .optional(),
});
/** A finance chart as #402's MACD PR reads it: that, and the MACD panel. A line over the price has no band. */
const ThirdChartSpec = SecondChartSpec.extend({
  panes: z
    .array(
      z.discriminatedUnion("kind", [
        FirstRsiChartSpec.shape.panes.unwrap().element,
        z.strictObject({
          kind: z.literal("macd"),
          label: label402(40).min(1),
          unit: label402(20).min(1),
          series: z
            .array(
              z.strictObject({
                name: label402(40).min(1),
                style: z.enum(["solid", "dash", "bar"]),
                values: z.array(z.number().finite().nullable()).max(500),
                asOf: z.array(label402(100).nullable()).max(500).optional(),
              }),
            )
            .length(3),
        }),
      ]),
    )
    .min(1)
    .max(2)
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

describe("every indicator on every surface (#402 C6, C7, C14)", { timeout: 20_000 }, () => {
  async function asked(text = "AAPL 6개월 봉 차트에 지표 모두 원화 기준") {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({ runTools: true }));
    const s = await start(runtimes);
    const c = s.app.conversations!.create(s.f.users.owner.id);
    const r = await s.send(s.f.cookies.owner, c.id, text);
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
  const UNDER = ["RSI(14)", "MACD(12, 26, 9)"];
  const MACD = ["MACD", "MACD 신호선", "MACD 막대"];
  const BAND = "볼린저(20, 2σ)";
  const BANDS = ["볼린저 위", "볼린저 가운데", "볼린저 아래"];
  const all = (html: string) => {
    // Every page has the six buttons, all on (#402 C23), whoever reads it.
    const boxes = [...html.matchAll(/<input type="checkbox"[^>]*>/g)].map((m) => m[0]);
    expect(boxes.map((b) => /aria-label="([^"]*)"/.exec(b)![1])).toEqual([BAND, ...AVERAGES, ...UNDER]);
    for (const b of boxes) expect(b).toMatch(/ checked>$/);
    drawn(html);
  };
  const drawn = (html: string) => {
    expect(html).toContain('<rect class="candle"');
    for (const name of [BAND, ...AVERAGES]) expect(html).toContain(`>${name}</text>`); // the legend
    expect(html).toMatch(/<polygon class="band" points="\d/);
    expect(html.match(/class="line band-edge" points="\d/g)!.length).toBeGreaterThanOrEqual(2);
    expect(html).toMatch(/class="line overlay" points="\d/);
    expect(html).toContain('class="line rsi" points="');
    expect(html).toContain(">RSI(14)</text>");
    expect(html.match(/class="line macd" points="\d/g)!.length).toBeGreaterThanOrEqual(2);
    expect(html).toContain('<rect class="macd-bar"');
    expect(html).toContain(">MACD(12, 26, 9) · USD</text>");
  };

  it("the original, the public link, a share, a fork copy, the SVG and the CSV all have the six; a revoke takes it back", async () => {
    const { app, c, part, get, post } = await asked();
    const chart = part.chart!;
    const raw = `/a/${chart.artifactId}/v/${chart.version}/raw`;
    all((await get("owner", raw)).body);
    const download = (await get("owner", raw.replace("/raw", "/download"))).body;
    drawn(download);
    expect(download).not.toMatch(/<input|<label|<g class="(pane )?i\d/); // the SVG: no button, every indicator
    all((await get("owner", raw.replace("/raw", "/download?format=html"))).body);
    const csv = (await get("owner", `/a/${part.artifactId}/v/1/download`)).body.split("\r\n");
    const columns = [...BANDS, ...AVERAGES]
      .flatMap((name) => [name, `${name}(KRW)`])
      .concat("RSI(14)", MACD, "출처", "기준 시각");
    expect(csv[0]!.split(",").slice(-columns.length)).toEqual(columns);
    expect(csv.at(-2)).toMatch(/(,\d+(\.\d+)?){13}(,-?\d+(\.\d+)?){3},Yahoo Finance,/);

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

  it("C6, C7: a snapshot share has the six and is read by an earlier build; a later answer is not in it", async () => {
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
    expect(tables[0]!.columns.map((x) => x.label)).toEqual(
      expect.arrayContaining([...BANDS, ...AVERAGES, "RSI(14)", ...MACD]),
    );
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
    expect(SecondChartSpec.safeParse(JSON.parse(content)).success).toBe(false);
    expect(ThirdChartSpec.safeParse(JSON.parse(content)).success).toBe(false);
    // Without the band it is the chart that build made: read there, and not by the one before it.
    const { panes, overlays, views, ...rest } = JSON.parse(content) as FinanceChartSpec;
    const lines = (x: FinanceChartSpec["overlays"]) => x!.filter((o) => !o.band);
    const averages = {
      ...rest,
      overlays: lines(overlays),
      views: views!.map((v) => ({ ...v, overlays: lines(v.overlays) })),
    };
    const five = { ...averages, panes };
    expect(ThirdChartSpec.safeParse(five).success).toBe(true);
    expect(SecondChartSpec.safeParse(five).success).toBe(false);
    // Nor with the band in the other basis only: never a chart without it.
    expect(ThirdChartSpec.safeParse({ ...five, views }).success).toBe(false);
    // Without the MACD panel too it is the one before's.
    const four = { ...averages, panes: panes!.slice(0, 1) };
    expect(SecondChartSpec.safeParse(four).success).toBe(true);
    expect(FirstRsiChartSpec.safeParse(four).success).toBe(false);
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

  it("C7: 25 days with RSI and MACD asked are read by the build that first drew RSI (no MACD panel is stored), 40 are not; 19 and 20 days with a band likewise", () => {
    const spec = (days: number, indicators = ["rsi14", "macd"]) => {
      const rows = [...Array(days)].map((_, i) => {
        const date = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        const close = 100 + ((i * 3) % 7);
        const meta = {
          source: "Yahoo Finance",
          asOf: `${date}T21:00:00.000Z`,
          timeZone: "America/New_York",
          delayed: false,
          kind: "close" as const,
          label: `Yahoo Finance · ${date} 16:00 ET 종가`,
        };
        return { date, open: close, high: close, low: close, close, volume: 1, meta };
      });
      return buildFinanceArtifacts({
        kind: "line",
        indicators,
        range: "6mo",
        currency: undefined,
        fx: undefined,
        symbols: [{ symbol: "TEST", market: "US", currency: "USD", rows }],
      }).chart.spec;
    };
    expect(FirstRsiChartSpec.safeParse(spec(25)).success).toBe(true);
    expect(spec(25).notes!.at(-1)).toBe("MACD(12, 26, 9)를 계산할 이력이 모자라요.");
    for (const schema of [FirstRsiChartSpec, SecondChartSpec])
      expect(schema.safeParse(spec(40)).success).toBe(false);
    expect(FinanceChartSpec.safeParse(spec(40)).success).toBe(true);
    const short = spec(19, ["bollinger", "rsi14"]);
    for (const schema of [FirstRsiChartSpec, SecondChartSpec, ThirdChartSpec])
      expect(schema.safeParse(short).success).toBe(true);
    expect(short.notes!.at(1)).toBe("볼린저(20, 2σ)를 계산할 이력이 모자라요.");
    const band = spec(20, ["bollinger", "rsi14"]);
    for (const schema of [FirstRsiChartSpec, SecondChartSpec, ThirdChartSpec])
      expect(schema.safeParse(band).success).toBe(false);
    expect(FinanceChartSpec.safeParse(band).success).toBe(true);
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
    const gap = JSON.stringify({
      ...spec,
      panes: spec.panes!.map((p) => ({
        ...p,
        series: p.series.map((x) => ({ ...x, values: x.values.map(() => null) })),
      })),
      overlays: spec.overlays!.map((o) => {
        const gaps = o.values.map(() => null);
        return { ...o, values: gaps, ...(o.band ? { band: { upper: gaps, lower: gaps } } : {}) };
      }),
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
      const r = (await host.runTool("finance_chart", { ...ALL, ...input }, scope)) as {
        ok: boolean;
        code?: string;
      };
      expect(app.artifacts!.list(c.id)).toHaveLength(r.ok ? 2 : 0);
      expect(app.artifacts!.financePairs(scope.runId)).toHaveLength(r.ok ? 1 : 0);
      return r.code ?? "ok";
    };
    const ALL = { chart: "candle", indicators: ["bollinger", "sma20", "sma50", "sma200", "rsi14", "macd"] };
    const owner = f.users.owner.id;
    expect(await call(kid.id, { symbols: ["AAPL"] })).toBe("finance_not_allowed");
    app.users!.setSkills(kid.id, ["us-stock-skill"]);
    expect(await call(kid.id, { symbols: ["005930"] })).toBe("finance_not_allowed");
    expect(await call(kid.id, { symbols: ["AAPL"] })).toBe("ok");
    expect(await call(owner, { symbols: ["AAPL", "NVDA"], chart: "compare" })).toBe("finance_bad_input");
    const compared = { symbols: ["AAPL", "005930"], chart: "compare", indicators: ["rsi14"] };
    expect(await call(owner, { ...compared, indicators: ["rsi14", "sma20"] })).toBe("finance_bad_input");
    expect(await call(kid.id, compared)).toBe("finance_not_allowed"); // the Korean symbol is not theirs
    expect(await call(owner, compared)).toBe("ok");
    expect(await call(owner, { symbols: ["AAPL"], indicators: ["sma60"] })).toBe("finance_bad_input");
    // Not a public input: a model cannot ask for the longer history.
    expect(await call(owner, { symbols: ["AAPL"], historyRows: 520 })).toBe("finance_bad_input");
    status = 500;
    expect(await call(owner, { symbols: ["005930"] })).toBe("finance_http_error");
    expect(await call(owner, compared)).toBe("finance_http_error");
    const c = app.conversations!.create(owner);
    const scope = { userId: owner, conversationId: c.id, runId: crypto.randomUUID() };
    expect(await host.runTool("us_history", { symbol: "AAPL", historyRows: 520 }, scope)).toEqual({
      ok: false,
      code: "finance_bad_input",
    });
  });

  it("C3, C15: a price request that fails, whichever it is, stores no table, chart or pair", async () => {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    type Page = { status: number; contentType: string; body: string };
    let change: (page: Page, n: number) => Page = (p) => p;
    let slow = "-"; // the address whose request times out
    const { app, f } = await start(new RuntimeRegistry(), {
      worker: async (job, proxy) => {
        if (job.steps.some((s) => s.url.includes(slow))) return { ok: false, code: "web_timeout" } as never;
        const r = (await fixture(job, proxy)) as unknown as { responses: Page[] };
        const responses = r.responses.map((p, k) => {
          const n = /&page=(\d+)$/.exec(job.steps[k]!.url)?.[1];
          if (n) return change(p, Number(n));
          const us = ["range=1mo&", "range=1y&"].findIndex((x) => job.steps[k]!.url.includes(x));
          return us < 0 ? p : change(p, us + 1);
        });
        return { ...r, responses } as never;
      },
    });
    const host = (
      app.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const stored = async (symbol = "005930", more: object = {}) => {
      const c = app.conversations!.create(f.users.owner.id);
      const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
      const input = {
        symbols: [symbol],
        range: "1mo",
        chart: "candle",
        indicators: ["bollinger", "sma20", "sma50", "sma200", "rsi14", "macd"],
        ...more,
      };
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
      for (const range of [1, 2]) {
        change = (p, n) => (n === range ? bad(p) : p); // a US stock: the month shown, or the year behind it
        expect(await stored("AAPL")).toEqual([code, 0, 0]);
      }
    }
    change = (p) => p;
    for (const [symbol, address] of [
      ["005930", "&page=1"],
      ["005930", "&page=4"],
      ["AAPL", "range=1mo"],
      ["AAPL", "range=1y"],
    ] as const) {
      slow = address;
      expect(await stored(symbol), address).toEqual(["finance_timeout", 0, 0]);
    }
    // A comparison (C17): the second symbol's required requests alike; the Korean trade check is not one.
    const compared = { symbols: ["005930", "AAPL"], chart: "compare", indicators: ["rsi14"] };
    for (const address of ["range=1mo", "range=1y"]) {
      slow = address;
      expect(await stored("", compared), address).toEqual(["finance_timeout", 0, 0]);
    }
    slow = "/basic";
    expect(await stored("", compared)).toEqual(["ok", 2, 1]);
    slow = "-";
    expect(await stored("AAPL")).toEqual(["ok", 2, 1]);
    // #369 (C2): only a weekend's row — a history, but nothing to draw.
    change = (p, n) => {
      const [row] = JSON.parse(p.body) as object[];
      return { ...p, body: JSON.stringify(n === 1 ? [{ ...row, localTradedAt: "2026-11-07" }] : []) };
    };
    expect(await stored()).toEqual(["finance_not_found", 0, 0]);
    change = (p, n) => cut(p, n === 1 ? 30 : 0); // a short history, then empty pages
    expect(await stored()).toEqual(["ok", 2, 1]);
  });

  it("C10: only a call that asked for indicators gets its sentence in `shown`", async () => {
    const { r, send, f, c } = await asked();
    const shown = (parts: MessagePart[]) =>
      parts.flatMap((p) => (p.type === "tool_result" ? [(p.output as { shown: string }).shown] : []))[0]!;
    const plain = shown((await send(f.cookies.owner, c.id, "AAPL 1개월 차트")).parts);
    expect(plain).not.toMatch(/RSI|MACD|moving average|Bollinger/);
    expect(shown(r.parts).startsWith(plain)).toBe(true);
    expect(shown(r.parts)).toContain("do not compute or draw them again");
    expect(shown(r.parts)).toContain(
      "(moving averages and Bollinger bands (20, 2σ) over the price, RSI(14) and MACD(12, 26, 9) under it)",
    );
    const rsi = shown((await send(f.cookies.owner, c.id, "AAPL 1개월 RSI 차트")).parts);
    expect(rsi).toContain("The indicators in the chart (RSI(14) under the price) are");
  });

  /** What `shown` says of the indicators asked for, of stocks with `days` closes; "" for none in the chart. */
  async function teller(days = 60, symbols = ["005930"]) {
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const { app, f } = await start(new RuntimeRegistry(), {
      worker: async (job, proxy) => {
        const r = (await fixture(job, proxy)) as unknown as { responses: { body: string }[] };
        const responses = r.responses.map((p, k) => {
          const page = Number(/&page=(\d+)$/.exec(job.steps[k]!.url)?.[1]);
          const rows = JSON.parse(p.body) as unknown[];
          return { ...p, body: JSON.stringify(days < 60 ? rows.slice(0, page === 1 ? days : 0) : rows) };
        });
        return { ...r, responses } as never;
      },
    });
    const host = (
      app.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const shown = async (...indicators: string[]) => {
      const c = app.conversations!.create(f.users.owner.id);
      const scope = { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() };
      const input = { symbols, range: "1mo", ...(indicators.length ? { indicators } : {}) };
      const r = (await host.runTool("finance_chart", input, scope)) as { output: { shown: string } };
      return r.output.shown;
    };
    const plain = await shown();
    return async (...indicators: string[]) => {
      const all = await shown(...indicators);
      expect(plain).not.toMatch(/indicator|RSI|MACD|moving average|Bollinger/);
      expect(all.startsWith(`${plain} The indicators`)).toBe(true);
      const how =
        " are the server's own computation: do not compute or draw them again, and quote their values with their 계산값 label (null: the history is too short — say so).";
      expect(all.endsWith(how)).toBe(true);
      return all.slice(plain.length + " The indicators".length, -how.length);
    };
  }
  const [BANDS_TOLD, MACD_TOLD] = ["Bollinger bands (20, 2σ)", "MACD(12, 26, 9)"];
  const EVERY = ["sma20", "sma50", "sma200", "bollinger", "rsi14", "macd"];
  const SIX = ` in the chart (moving averages and ${BANDS_TOLD} over the price, RSI(14) and ${MACD_TOLD} under it)`;

  // A few at a time: all of them in one test came near its time limit on a loaded machine.
  it.each<[string, [string[], string][]]>([
    [
      "the bands",
      [
        [["bollinger"], ` in the chart (${BANDS_TOLD} over the price)`],
        [["bollinger", "sma20"], ` in the chart (moving averages and ${BANDS_TOLD} over the price)`],
        [["bollinger", "rsi14"], ` in the chart (${BANDS_TOLD} over the price, RSI(14) under it)`],
      ],
    ],
    [
      "MACD",
      [
        [["macd"], ` in the chart (${MACD_TOLD} under the price)`],
        [["rsi14", "macd"], ` in the chart (RSI(14) and ${MACD_TOLD} under the price)`],
        [["macd", "sma200"], ` in the chart (moving averages over the price, ${MACD_TOLD} under it)`],
        [["bollinger", "macd"], ` in the chart (${BANDS_TOLD} over the price, ${MACD_TOLD} under it)`],
      ],
    ],
    [
      "averages or RSI alone: not the other",
      [
        [["sma20"], " in the chart (moving averages over the price)"],
        [["rsi14"], " in the chart (RSI(14) under the price)"],
        [
          ["sma20", "sma50", "sma200", "rsi14"],
          " in the chart (moving averages over the price, RSI(14) under it)",
        ],
      ],
    ],
    [
      "all six, in any order",
      [
        [EVERY, SIX],
        [[...EVERY].reverse(), SIX],
      ],
    ],
  ])("C10, C15: `shown` names what is drawn, no more — %s", async (_, rows) => {
    const said = await teller();
    for (const [asked, names] of rows) expect(await said(...asked), asked.join()).toBe(names);
  });

  it("C10, C15: `shown` with too few closes for one: it is not in the chart, and its values are null", async () => {
    const some = await teller(25);
    expect(await some(...EVERY)).toBe(
      ` in the chart (moving averages and ${BANDS_TOLD} over the price, RSI(14) under it)`,
    );
    expect(await some("bollinger", "macd")).toBe(` in the chart (${BANDS_TOLD} over the price)`);
    const few = await teller(16);
    expect(await few(...EVERY)).toBe(" in the chart (RSI(14) under the price)");
    for (const asked of [["bollinger"], ["macd", "sma20"], ["sma20"]]) expect(await few(...asked)).toBe("");
  });

  it("C7 (C10, C17): `shown` on a comparison: a line a symbol under the returns; nothing drawn, nothing named", async () => {
    const both = ["005930", "000660"];
    const drawn = await teller(60, both);
    expect(await drawn("rsi14")).toBe(" in the chart (RSI(14) under the returns, a line a symbol)");
    const none = await teller(14, both);
    expect(await none("rsi14")).toBe("");
  });

  it("C9 (C6, C7, C17): a comparison with RSI: the original, a share, a fork, a public link, the SVG and the CSV; the builds since the first RSI panel read it", async () => {
    const { app, c, r, get, post } = await asked("005930, AAPL 1개월 비교 차트에 RSI");
    const part = r.parts.find((p) => p.type === "table")!;
    const chart = part.chart!;
    const content = JSON.parse(app.artifacts!.version(chart.artifactId, 1)!.content) as FinanceChartSpec;
    for (const schema of [FirstRsiChartSpec, SecondChartSpec, ThirdChartSpec])
      expect(schema.parse(content)).toEqual(content);
    expect(BeforeChartSpec.safeParse(content).success).toBe(false);
    expect(content.panes!.map((p) => p.series.map((s) => s.name))).toEqual([["005930", "AAPL"]]);
    const drawnHere = (html: string) => {
      const lines = (cls: string) =>
        [...html.matchAll(new RegExp(`<polyline class="${cls}" points="\\d[^>]* stroke="([^"]*)"`, "g"))].map(
          (m) => m[1],
        );
      expect(lines("line rsi").length).toBeGreaterThanOrEqual(2);
      expect(lines("line rsi")).toEqual(lines("line"));
      expect(html).toContain(">RSI(14)</text>");
    };
    const page = (html: string) => {
      expect(html.match(/<input type="checkbox"[^>]*>/g)).toEqual([
        expect.stringMatching(/aria-label="RSI\(14\)".* checked>$/),
      ]);
      drawnHere(html);
    };
    const raw = `/a/${chart.artifactId}/v/1/raw`;
    page((await get("owner", raw)).body);
    const svg = (await get("owner", raw.replace("/raw", "/download"))).body;
    drawnHere(svg);
    expect(svg).not.toMatch(/<input|<label/);
    const csv = (await get("owner", `/a/${part.artifactId}/v/1/download`)).body.split("\r\n");
    expect(csv[0]!.split(",").slice(-3)).toEqual(["RSI(14)", "출처", "기준 시각"]);
    expect(csv.slice(-3, -1).map((l) => /,(\d+\.?\d*),(네이버 증권|Yahoo Finance),/.exec(l)?.[2])).toEqual([
      "네이버 증권",
      "Yahoo Finance",
    ]);
    const shared = await post("owner", `/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    const { id } = shared.json() as { id: string };
    page((await get("shared", raw)).body);
    const fork = await post("shared", `/api/shares/${id}/fork`);
    const copyId = (fork.json() as { conversation: { id: string } }).conversation.id;
    const copy = app
      .conversations!.messages(copyId, { limit: 50 })
      .flatMap((m) => m.parts as MessagePart[])
      .filter((p) => p.type === "table")
      .at(-1)!;
    expect(copy.chart!.artifactId).not.toBe(chart.artifactId);
    page((await get("shared", `/a/${copy.chart!.artifactId}/v/${copy.chart!.version}/raw`)).body);
    expect((await post("owner", `/api/shares/${id}`, {}, "DELETE")).statusCode).toBeLessThan(300);
    expect((await get("shared", raw)).statusCode).toBe(403);
    const link = await post("owner", `/api/artifacts/${chart.artifactId}/public-links`, {
      version: 1,
      expiresInDays: 7,
    });
    const { path: open } = link.json() as { path: string };
    page((await app.inject({ url: `${open}/raw`, headers: { host: "localhost:3000" } })).body);
  });
});

describe("adding an indicator to the chart of the answer before (#402 C20)", { timeout: 20_000 }, () => {
  const ASK =
    "어떤 차트인지 알 수 없어 그리지 않았어요. 종목과 기간을 알려 주세요. 지표는 20일·50일·200일 이동평균, 볼린저(20, 2σ), RSI(14), MACD(12, 26, 9)만, 한 종목의 가격 선이나 봉 차트에 그릴 수 있어요. 여러 종목 비교에는 RSI만 그릴 수 있어요.";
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
    const more = await say("200일선이랑 RSI랑 MACD도 추가해줘");
    expect(more.calls).toEqual([{ ...input, indicators: ["rsi14", "sma20", "sma200", "macd"] }]);
    const last = FinanceChartSpec.parse(JSON.parse(stored(more.charts[0]!)));
    expect(last.panes!.map((p) => p.label)).toEqual(["RSI(14)", "MACD(12, 26, 9)"]);
    expect([last.labels, last.series, last.panes![0]]).toEqual([old!.labels, old!.series, old!.panes![0]]);
    const made = stored(more.charts[0]!);
    const band = await say("볼린저도 추가해줘");
    expect(band.calls).toEqual([{ ...input, indicators: ["rsi14", "sma20", "sma200", "macd", "bollinger"] }]);
    const every = FinanceChartSpec.parse(JSON.parse(stored(band.charts[0]!)));
    expect(every.overlays!.map((o) => o.name)).toEqual(["볼린저(20, 2σ)", "20일 이동평균", "200일 이동평균"]);
    expect([every.panes, every.overlays!.slice(1)]).toEqual([last.panes, last.overlays]);
    expect(stored(more.charts[0]!)).toBe(made);
  });

  it("no chart, a failed one or two of them in the answer just before: no call, and it asks which — the symbol named again or not", async () => {
    let fail = false;
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const chart = {
      call: "finance_chart",
      input: { symbols: ["AAPL"], chart: "candle", range: "1mo" },
    };
    const { say } = await talk({
      worker: async (job, proxy) =>
        fail
          ? { ok: true, responses: [{ status: 500, contentType: "application/json", body: "{}" }] }
          : fixture(job, proxy),
      script: (input, memory, last) =>
        input.text === "둘" ? [chart, chart] : defaultScript(input, memory, last),
    });
    // Each chart is seconds on a loaded CI machine: only what the runtime itself must tell apart is drawn here, the
    // rest of the texts and last charts are the script's own (below).
    const [plain, named] = ["20일선도 추가해줘", "앞 AAPL 차트에 20일선도 추가해줘"];
    const asks = async (why: string, text: string) => {
      const r = await say(text);
      expect([r.calls, r.pairs, r.text], `${why}: ${text}`).toEqual([[], 0, ASK]);
    };
    const draw = async (text: string, charts: number) =>
      expect((await say(text)).charts, text).toHaveLength(charts);
    await asks("a new conversation", plain);
    await asks("a new conversation", named);
    await draw("AAPL 1개월 차트", 1);
    await say("고마워");
    await asks("an answer without a chart after one with it", named);
    fail = true;
    await draw("AAPL 1개월 차트", 0);
    fail = false;
    await asks("the last chart failed", named);
    await draw("둘", 2);
    await asks("two charts", named);
    await draw("둘", 2);
    await asks("two charts", plain);
  });

  it("another range, or a period an indicator is not drawn with: no call, nothing stored", async () => {
    const { say } = await talk();
    expect((await say("AAPL 1개월 봉 차트")).charts).toHaveLength(1);
    for (const text of [
      "1년으로 바꿔서 20일선도 추가해줘", // the one with a last chart; the others by the script's own tests below
      "60일선도 추가해줘",
      "AAPL 3개월 RSI 차트에 60일 이동평균",
      "AAPL 3개월 RSI(20)와 50일선 차트",
    ]) {
      const r = await say(text);
      expect([r.calls, r.pairs, r.text], text).toEqual([[], 0, ASK]);
    }
  });

  it("a chart that named no kind or range is kept with the server's own: line, 6 months", async () => {
    const { say, stored } = await talk({
      script: (input, memory, last) =>
        input.text === "하나"
          ? [{ call: "finance_chart", input: { symbols: ["AAPL"] } }]
          : defaultScript(input, memory, last),
    });
    const before = await say("하나");
    const r = await say("20일선만 추가해줘");
    expect(r.calls).toEqual([{ symbols: ["AAPL"], chart: "line", range: "6mo", indicators: ["sma20"] }]);
    const [old, spec] = [before, r].map((x) => FinanceChartSpec.parse(JSON.parse(stored(x.charts[0]!))));
    expect([spec!.labels, spec!.series]).toEqual([old!.labels, old!.series]);
  });

  it("C8: several symbols without a kind are kept as the server's comparison: RSI is added to the whole of it, an average is not", async () => {
    const { say, stored } = await talk({
      script: (input, memory, last) =>
        input.text === "여러"
          ? [{ call: "finance_chart", input: { symbols: ["AAPL", "NVDA"], range: "1mo" } }]
          : defaultScript(input, memory, last),
    });
    const before = await say("여러");
    expect(before.charts).toHaveLength(1);
    const content = stored(before.charts[0]!);
    const r = await say("RSI도 추가해줘");
    expect(r.calls).toEqual([
      { symbols: ["AAPL", "NVDA"], chart: "compare", range: "1mo", indicators: ["rsi14"] },
    ]);
    expect([r.pairs, r.charts.length]).toEqual([1, 1]);
    const [old, spec] = [content, stored(r.charts[0]!)].map((x) => FinanceChartSpec.parse(JSON.parse(x)));
    expect([spec!.labels, spec!.series]).toEqual([old!.labels, old!.series]);
    expect(spec!.panes![0]!.series.map((s) => s.name)).toEqual(["AAPL", "NVDA"]);
    expect(stored(before.charts[0]!)).toBe(content);
    const no = await say("20일선만 추가해줘");
    expect([no.calls, no.text]).toEqual([[], ASK]);
  });

  const LAST = { symbols: ["AAPL"], chart: "candle", range: "3mo", indicators: ["rsi14"] } as const;
  const said = (text: string, last: object | undefined) => {
    const steps = defaultScript({ text } as Parameters<FakeScript>[0], [], last as Parameters<FakeScript>[2]);
    const calls = steps.flatMap((s) => ("call" in s ? [s.input] : []));
    return calls.length ? calls : steps.flatMap((s) => ("text" in s ? [s.text] : [])).join("");
  };
  const AVERAGES = ["sma20", "sma50", "sma200"];
  const ALL = [...AVERAGES, "bollinger", "rsi14", "macd"];
  const chart = (kind: string, range: string, ...indicators: string[]) => ({
    symbols: ["AAPL"],
    chart: kind,
    range,
    ...(indicators.length ? { indicators } : {}),
  });

  it.each<[string, string[]]>([
    ["20일선도 추가해줘", ["sma20"]],
    ["20일선만 추가해 주세요.", ["sma20"]],
    ["이동평균도 추가해줘", AVERAGES],
    ["RSI(14)랑 50일 이동평균 추가해줘", ["sma50"]],
    ["앞 차트에 20일선이랑 200일선도 추가해줘", ["sma20", "sma200"]],
    ["앞 AAPL 차트에 20일선도 추가해줘", ["sma20"]],
    ["AAPL 차트에 20일선도 추가해줘", ["sma20"]],
    ["MACD도 추가해줘", ["macd"]],
    ["앞 차트에 MACD랑 20일선도 추가해줘", ["macd", "sma20"]],
    ["볼린저도 추가해줘", ["bollinger"]],
    ["볼린저 밴드랑 20일선도 추가해줘", ["bollinger", "sma20"]],
    ["지표 모두 추가해줘", [...AVERAGES, "bollinger", "macd"]],
    ["보조 지표도 추가해줘", [...AVERAGES, "bollinger", "macd"]],
  ])("the shape that adds: %s", (text, more) => {
    expect(said(text, LAST)).toEqual([{ ...LAST, indicators: ["rsi14", ...more] }]);
    expect(said(text, { ...LAST, currency: "KRW" })).toEqual([
      { ...LAST, currency: "KRW", indicators: ["rsi14", ...more] },
    ]);
    expect(said(text, undefined)).toBe(ASK);
    expect(said(text, { ...LAST, symbols: ["AAPL", "NVDA"], chart: "line" })).toBe(ASK);
    // To a comparison only what it can have: every one of them is RSI there, and an average named is not left out.
    const compared = { ...LAST, symbols: ["AAPL", "NVDA"], chart: "compare" };
    expect(said(text, compared)).toEqual(/지표 모두|보조 지표/.test(text) ? [compared] : ASK);
  });

  const COMPARED = { symbols: ["AAPL", "005930"], chart: "compare", range: "1y", currency: "USD" };
  it.each([
    "RSI도 추가해줘",
    "RSI(14) 추가해줘",
    "앞 차트에 RSI도 추가해줘",
    "지표 모두 추가해줘",
    "보조 지표도 추가해줘",
    "지표 모두랑 RSI 추가해줘",
  ])("C8, C10: added to a comparison, the whole of it, with RSI only: %s", (text) => {
    expect(said(text, COMPARED)).toEqual([{ ...COMPARED, indicators: ["rsi14"] }]);
  });
  it.each([
    "MACD도 추가해줘",
    "RSI랑 MACD도 추가해줘",
    "지표 모두랑 20일선도 추가해줘",
    "이동평균도 추가해줘",
    // One of its symbols alone, the first or another: a chart of that one, or the comparison? It asks.
    "앞 AAPL 차트에 RSI도 추가해줘",
    "AAPL 차트에 지표 모두 추가해줘",
    "앞 005930 차트에 RSI도 추가해줘",
  ])("C8, C10: asked about after a comparison, not drawn without a word: %s", (text) => {
    expect(said(text, COMPARED)).toBe(ASK);
  });

  it.each<[string, object]>([
    ["AAPL 차트", chart("line", "6mo")],
    ["AAPL 1년 RSI 차트", chart("line", "1y", "rsi14")],
    ["AAPL 가격 차트 1개월", chart("line", "1mo")],
    ["AAPL 3개월 RSI 봉 차트 원화 기준", { ...chart("candle", "3mo", "rsi14"), currency: "KRW" }],
    ["AAPL 봉 차트에 이동평균과 RSI", chart("candle", "6mo", ...AVERAGES, "rsi14")],
    ["AAPL 20일선, 200일 이동평균 차트에 RSI(14)", chart("line", "6mo", "sma20", "sma200", "rsi14")],
    ["AAPL 6개월 MACD 차트", chart("line", "6mo", "macd")],
    ["AAPL 3개월 RSI와 MACD 봉 차트", chart("candle", "3mo", "rsi14", "macd")],
    ["AAPL 볼린저 차트", chart("line", "6mo", "bollinger")],
    ["AAPL 3개월 봉 차트에 볼린저 밴드와 RSI", chart("candle", "3mo", "bollinger", "rsi14")],
    ["AAPL 지표 모두 차트", chart("line", "6mo", ...ALL)],
    ["AAPL 1년 보조 지표 봉 차트", chart("candle", "1y", ...ALL)],
    ["AAPL 1년 봉 차트에 지표 모두", chart("candle", "1y", ...ALL)],
    ["AAPL,NVDA 차트", { symbols: ["AAPL", "NVDA"], chart: "compare", range: "6mo" }],
    // A comparison (C17): RSI, and every one it can have is RSI.
    ...(
      [
        ["AAPL, NVDA 3개월 RSI 비교 차트", "3mo"],
        ["AAPL, NVDA 차트에 RSI(14)", "6mo"],
        ["AAPL, NVDA 1년 지표 모두 비교 차트", "1y"],
        ["AAPL, NVDA 1년 비교 차트에 보조 지표", "1y"],
      ] as const
    ).map(([text, range]): [string, object] => [
      text,
      { symbols: ["AAPL", "NVDA"], chart: "compare", range, indicators: ["rsi14"] },
    ]),
    ["AAPL 재무 차트", { symbols: ["AAPL"], chart: "financials" }],
    // A ticker that only begins like an indicator's name is a stock.
    ["RSIX 차트", { ...chart("line", "6mo"), symbols: ["RSIX"] }],
    ["MACDX 3개월 차트", { ...chart("line", "3mo"), symbols: ["MACDX"] }],
  ])("the shape of a new chart: %s", (text, input) => {
    expect(said(text, LAST)).toEqual([input]); // nothing of the last chart is taken over
  });

  it.each([
    // Adding, with more than the shape has: another range, kind, basis or symbol, or a word it does not know.
    "1년으로 바꿔서 20일선도 추가해줘",
    "3개월로 바꿔서 50일 이동평균 추가해줘",
    "12개월 20일선도 추가해줘",
    "봉 차트에 20일선도 추가해줘",
    "달러 기준 200일선도 추가해줘",
    "NVDA 차트에 20일선도 추가해줘",
    "NVDA 20일선도 추가해줘",
    "AAPL 1년으로 바꿔서 20일선도 추가해줘",
    "삼성전자에도 20일선 추가해줘",
    "RSI 빼고 20일선만 추가해줘",
    // Every indicator with its own days: one that is not drawn is enough.
    "RSI(20)도 추가해줘",
    "RSI(20)와 50일선 추가해줘",
    "50일선이랑 RSI(20) 추가해줘",
    "RSI(14)랑 60일선 추가해줘",
    "20일선이랑 60일선도 추가해줘",
    "20주 이동평균도 추가해줘",
    "앞 차트에 60일선도 추가해줘",
    "MACD(5, 35, 5)도 추가해줘",
    "볼린저(10, 2σ)도 추가해줘",
    "볼린저(20, 2σ)도 추가해줘", // its name with its numbers is no word of the two shapes, as MACD's is not
    "볼린저(20, 3σ)랑 20일선도 추가해줘",
    "60일 볼린저 밴드도 추가해줘",
    "AAPL 볼린저(20, 1σ) 차트",
    "AAPL, NVDA 3개월 볼린저 비교 차트",
    "볼린저 차트",
    "AAPL 3개월 RSI(20)와 50일선 차트",
    "AAPL 3개월 RSI 20일선 차트",
    "AAPL 3개월 5·20일선 봉 차트",
    "AAPL, NVDA 3개월 MACD 비교 차트",
    // An indicator's word with a number is no stock, and a stock by its Korean name is asked about, not repeated.
    "RSI20 차트",
    "RSI 차트",
    "MACD9 3개월 차트",
    "삼성전자 3개월 이동평균 차트",
    "삼성전자 지표 모두 차트",
    // A new chart that no shape has, or that takes no indicator.
    "AAPL 5년 RSI 차트",
    "AAPL 1년 차트 3개월",
    "AAPL, NVDA 3개월 RSI와 MACD 비교 차트",
    "AAPL, NVDA 3개월 비교 차트에 지표 모두와 20일선",
    "AAPL, NVDA 가격 차트에 RSI",
    "AAPL, NVDA 가격 차트에 지표 모두",
    "AAPL 재무 차트에 RSI",
    "AAPL 재무 차트에 지표 모두",
  ])("any other text is asked about, not guessed at: %s", (text) => {
    for (const last of [LAST, undefined]) expect(said(text, last)).toBe(ASK);
  });

  it("a text that is not about a chart is left to the other scripts", () => {
    for (const text of [
      "우유를 장보기에 추가해줘",
      "RSI가 뭐야?",
      "MACD가 뭐야?",
      "볼린저 밴드가 뭐야?",
      "차트가 뭐야?",
    ])
      expect(said(text, LAST), text).not.toBe(ASK);
  });
});
