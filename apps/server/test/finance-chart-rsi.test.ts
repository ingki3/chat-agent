import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ArtifactRefPart,
  CitationNotePart,
  CitationRefPart,
  DividerPart,
  FileRefPart,
  FINANCE_DISCLAIMER,
  FinanceChartSpec,
  FinanceKind,
  FinanceMissing,
  FinanceNotePart,
  ISO_WITH_OFFSET,
  Message,
  type MessagePart,
  ReasoningPart,
  ResearchPart,
  RuntimeId,
  SharedView,
  TextPart,
  ToolCallPart,
  ToolResultPart,
} from "@agentlee/shared";
import { z } from "zod";
import { checkStructured } from "../src/artifacts/store.js";
import { buildFinanceArtifacts } from "../src/finance/chart.js";
import type { FinanceWorker } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { defaultScript, FakeRuntime, type FakeScript } from "../src/runtime/fake.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import { knownSecrets } from "../src/secrets/known.js";
import { SATURDAY, start } from "./helpers/finance-chart-app.js";

/**
 * The chart's indicators under the run manager (#402): the stored chart on every surface.
 * The calculation and the drawing are in `finance-chart.test.ts`. No network (`helpers/finance-chart-app.ts`).
 */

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
/**
 * A finance chart as the build before a comparison's MACD reads it (#402): a MACD panel may name its symbol, and there
 * are up to six. An install may be put back to that build and to none before it, so what is stored now must be read by
 * this — pinned here, never changed with the code. (A band is not on a comparison.)
 */
const [rsiPane, macdPane] = ThirdChartSpec.shape.panes.unwrap().element.options;
const ReadingChartSpec = ThirdChartSpec.extend({
  panes: z
    .array(
      z.discriminatedUnion("kind", [rsiPane, macdPane.extend({ symbol: label402(100).min(1).optional() })]),
    )
    .min(1)
    .max(6)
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
/**
 * The same of the build before the chart in the answer (#306, `3624ab49`): what changed since is written out as it was
 * there and never follows the code; the parts and the rest of `SharedView` taken from it are the same in both. Not
 * strict, as there: a field it does not know is dropped. (That build shows the artifact cards on their own.)
 */
const Before306Message = z.object({
  id: z.string(),
  conversationId: z.string(),
  seq: z.number().int(),
  role: z.enum(["user", "assistant", "system"]),
  parts: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text: z.string() }),
      ToolCallPart,
      ToolResultPart,
      CitationRefPart,
      z.object({
        type: z.literal("artifact_ref"),
        artifactId: z.string(),
        version: z.number().int().positive().optional(),
      }),
      z.object({ type: z.literal("file_ref"), fileId: z.string(), name: z.string().optional() }),
      z.object({
        type: z.literal("table"),
        columns: z.array(z.object({ key: z.string(), label: z.string(), unit: z.string().optional() })),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
        source: z.string().optional(),
        asOf: z.string().optional(),
        artifactId: z.string().optional(),
        artifactVersion: z.number().int().positive().optional(),
      }),
      DividerPart,
      z.object({
        type: z.literal("finance_note"),
        // A source's six fields then: no `market` (#324), no `queried` (#310).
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
      }),
      CitationNotePart,
      ResearchPart,
      ReasoningPart,
    ]),
  ),
  runtime: RuntimeId.nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  status: z.enum(["pending", "streaming", "complete", "stopped", "error"]),
  revision: z.number().int(),
  replaces: z.string().nullable(),
  createdAt: z.number(),
});
const Before306SharedView = SharedView.extend({ messages: z.array(Before306Message) });

describe("every indicator on every surface (#402 C6, C7, C14)", { timeout: 20_000 }, () => {
  async function asked(
    text = "AAPL 6개월 봉 차트에 지표 모두 원화 기준",
    o: { script?: FakeScript; worker?: FinanceWorker } = {},
  ) {
    const runtimes = new RuntimeRegistry();
    runtimes.register(new FakeRuntime({ runTools: true, ...(o.script ? { script: o.script } : {}) }));
    const s = await start(runtimes, o.worker ? { worker: o.worker } : {});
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

  // First in the file: each test's app leaves its registered secrets behind, and this one stores the most (#407).
  it("C9 (C6, C7, C17): a comparison with RSI: the original, a share, a fork, a public link, the SVG and the CSV; the builds since the first RSI panel read it — and with a MACD panel a symbol, read by the build before those were drawn and by none before it", async () => {
    // One answer's three comparisons with MACD: five symbols under RSI, two alone, and one of two (the other's history
    // too short for a panel). `names`: the symbols with a panel.
    const forms = [
      { symbols: ["005930", "000660", "005380", "AAPL", "NVDA"], indicators: ["rsi14", "macd"] },
      { symbols: ["005930", "AAPL"], indicators: ["macd"] },
      { symbols: ["035420", "AAPL"], indicators: ["macd"], names: ["AAPL"] },
    ].map((x) => ({ names: x.symbols, ...x }));
    const fixture = fixtureFinanceWorker(() => SATURDAY);
    const { app, db, f, c, r, get, post, send } = await asked("005930, AAPL 1개월 비교 차트에 RSI", {
      script: (input, memory, last) =>
        input.text === "셋"
          ? forms.map(({ symbols, indicators }) => ({
              call: "finance_chart",
              input: { symbols, chart: "compare", range: "1mo", indicators },
            }))
          : defaultScript(input, memory, last),
      worker: async (job, proxy) => {
        // 035420, a stock listed 20 trading days ago: the first of 005930's rows, and no more.
        const steps = job.steps.map((s) => ({ ...s, url: s.url.replace("035420", "005930") }));
        const r = (await fixture({ ...job, steps }, proxy)) as unknown as {
          responses: { body: string }[];
        };
        const responses = r.responses.map((p, k) => {
          const page = /\/035420\/price\?.*&page=(\d+)$/.exec(job.steps[k]!.url)?.[1];
          if (!page) return p;
          return {
            ...p,
            body: JSON.stringify((JSON.parse(p.body) as unknown[]).slice(0, page === "1" ? 20 : 0)),
          };
        });
        return { ...r, responses } as never;
      },
    });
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

    // A panel a symbol, each with its symbol's name.
    /** The row itself: the store masks a known secret on every read, stored or not. */
    const row = (id: string) =>
      (
        db.$client.prepare("select content from artifact_versions where artifact_id = ?").get(id) as {
          content: string;
        }
      ).content;
    const talk = app.conversations!.create(f.users.owner.id);
    const three = await send(f.cookies.owner, talk.id, "셋");
    const charts = three.parts
      .flatMap((p) => (p.type === "table" ? [{ id: p.chart!.artifactId, table: p.artifactId! }] : []))
      .map(({ id, table }, i) => ({
        id,
        table,
        names: forms[i]!.names,
        spec: JSON.parse(row(id)) as FinanceChartSpec,
      }));
    expect(
      charts.map(({ spec }) => spec.panes!.map((p) => (p.kind === "macd" ? p.symbol : p.label))),
    ).toEqual([["RSI(14)", "005930", "000660", "005380", "AAPL", "NVDA"], ["005930", "AAPL"], ["AAPL"]]);
    // Whatever build an install is put back to that may be: it reads all three as they are. The ones before it refuse
    // each — never a part of it.
    for (const { spec } of charts) {
      expect(ReadingChartSpec.parse(spec)).toEqual(spec);
      expect(FinanceChartSpec.parse(spec)).toEqual(spec);
      for (const schema of [BeforeChartSpec, FirstRsiChartSpec, SecondChartSpec, ThirdChartSpec])
        expect(schema.safeParse(spec).success).toBe(false);
    }
    // An earlier build's tab reads the messages, in the conversation and in a snapshot of it; taken back, nothing.
    const labels = (messages: z.infer<typeof BeforeMessage>[]) =>
      messages
        .flatMap((m) => m.parts)
        .flatMap((p) =>
          p.type === "table" ? [p.columns.map((x) => x.label).filter((l) => /RSI|MACD/.test(l))] : [],
        );
    const columns = [["RSI(14)", ...MACD], MACD, MACD];
    const list = (await get("owner", `/api/conversations/${talk.id}/messages`)).json() as { items: unknown };
    expect(labels(z.array(BeforeMessage).parse(list.items))).toEqual(columns);
    const snapshot = await post("owner", `/api/conversations/${talk.id}/shares`, {
      target: { audience: "family" },
      mode: "snapshot",
      boundaryMessageId: three.run.assistantMessageId,
    });
    const { id: snapshotId } = snapshot.json() as { id: string };
    const view = await get("shared", `/api/shares/${snapshotId}/view`);
    expect(labels(BeforeSharedView.parse(view.json()).messages)).toEqual(columns);
    const first = `/a/${charts[0]!.id}/v/1/raw`;
    expect((await get("shared", first)).statusCode).toBe(200);
    expect((await post("owner", `/api/shares/${snapshotId}`, {}, "DELETE")).statusCode).toBeLessThan(300);
    expect((await get("shared", first)).statusCode).toBe(403);
    const named = (html: string, names: string[]) => {
      const titles = names.map((s) => `${s} MACD(12, 26, 9)`);
      const heads = [...html.matchAll(/<text[^>]*>([^<]*MACD\([^)]*\) · [A-Z]{3})<\/text>/g)].map(
        (m) => m[1]!,
      );
      expect([...new Set(heads)]).toEqual(titles.map((t) => `${t} · ${/^\d/.test(t) ? "KRW" : "USD"}`));
      const day = [...html.matchAll(/<title>(\d{4}-[^<]*)<\/title>/g)].at(-1)![1]!.split("\n");
      expect(day.filter((l) => l.includes("MACD")).map((l) => l.split(":")[0])).toEqual(titles);
    };
    /** The forks and the public links made so far: a later call reads the earlier ones again. */
    const made: { copy: string; open: string }[][] = charts.map(() => []);
    /** Every surface but the answer's frame (`apps/web/test/finance-chart.test.ts`), without `secret`. */
    const everywhere = async (secret?: string) => {
      const read = async (res: ReturnType<typeof get>, names: string[]) => {
        const { statusCode, body } = await res;
        expect(statusCode, body.slice(0, 200)).toBe(200);
        named(body, names);
        if (secret) expect(body).not.toContain(secret);
      };
      const share = await post("owner", `/api/conversations/${talk.id}/shares`, {
        target: { audience: "family" },
        mode: "live",
      });
      const { id: shareId } = share.json() as { id: string };
      const fork = await post("shared", `/api/shares/${shareId}/fork`);
      const forked = app
        .conversations!.messages((fork.json() as { conversation: { id: string } }).conversation.id, {
          limit: 50,
        })
        .flatMap((m) => m.parts as MessagePart[])
        .flatMap((p) => {
          if (p.type !== "table") return [];
          for (const { id, table } of charts)
            for (const x of [id, table]) expect(JSON.stringify(p)).not.toContain(x);
          return [p.chart!.artifactId];
        });
      expect(forked).toHaveLength(charts.length);
      for (const [i, { id, names, spec }] of charts.entries()) {
        await read(get("owner", `/a/${id}/v/1/raw`), names);
        await read(get("owner", `/a/${id}/v/1/download`), names);
        await read(get("shared", `/a/${id}/v/1/raw`), names);
        const link = await post("owner", `/api/artifacts/${id}/public-links`, {
          version: 1,
          expiresInDays: 7,
        });
        expect(link.statusCode, link.body).toBe(201);
        made[i]!.push({ copy: forked[i]!, open: (link.json() as { path: string }).path });
        for (const { copy, open } of made[i]!) {
          await read(get("shared", `/a/${copy}/v/1/raw`), names);
          await read(app.inject({ url: `${open}/raw`, headers: { host: "localhost:3000" } }), names);
        }
        for (const stored of [id, ...made[i]!.map((m) => m.copy)].map(row)) {
          expect((JSON.parse(stored) as FinanceChartSpec).panes).toEqual(spec.panes);
          if (secret) expect(stored).not.toContain(secret);
        }
      }
    };
    await everywhere();
    // A secret known only later: the stored rows lose it and nothing else.
    const secret = charts[0]!.spec.sources!.find((s) => s.startsWith("AAPL"))!;
    for (const { id } of charts) expect(row(id)).toContain(secret);
    knownSecrets.add(secret);
    try {
      await app.storedRescrub!.idle();
      for (const { id, spec } of charts) {
        expect(row(id)).not.toContain(secret);
        expect(JSON.parse(row(id))).toEqual({
          ...spec,
          sources: spec.sources!.map((s) => s.replace(secret, "[숨김]")),
        });
      }
      await everywhere(secret);
      expect(made.map((m) => m.length)).toEqual([2, 2, 2]);
    } finally {
      knownSecrets.remove(secret);
    }
  });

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

    // A public link of the chart: what the check before it finds (#367 B6), then the link. No secret, no
    // personal data, no address outside, and no coordinates: the numbers the server stored are none (#524). So the
    // table's.
    const checked = await get("owner", `/api/artifacts/${chart.artifactId}/public-links/check?version=1`);
    const none = {
      version: 1,
      secret: false,
      emails: 0,
      phones: 0,
      externalHosts: [],
      externalHostsMore: 0,
    };
    expect(checked.statusCode, checked.body).toBe(200);
    expect(checked.json()).toEqual(none);
    const ofTable = await get("owner", `/api/artifacts/${part.artifactId}/public-links/check?version=1`);
    expect(ofTable.json()).toEqual(none);
    // The fork's copy has no record of the call that stored it: counted as any chart.
    const ofCopy = await get(
      "shared",
      `/api/artifacts/${copy.chart!.artifactId}/public-links/check?version=${copy.chart!.version}`,
    );
    expect((ofCopy.json() as { coordinates?: number }).coordinates).toBeGreaterThan(0);
    const link = await post("owner", `/api/artifacts/${chart.artifactId}/public-links`, {
      version: 1,
      expiresInDays: 7,
    });
    expect(link.statusCode, link.body).toBe(201);
    const { path: open, check } = link.json() as { path: string; check: unknown };
    expect(check).toEqual(checked.json());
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

  it("#367 T3: a build from before the chart in the answer (#306) reads the message list and the shared view: the table's rows and columns, no chart", async () => {
    const { app, c, part, get, post } = await asked();
    // The rate's source is stored with `market` (#324). Another answer whose source was only the time asked (#310:
    // `queried`), as the server stores it.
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
    const shared = await post("owner", `/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(shared.statusCode, shared.body).toBe(201);
    const { id } = shared.json() as { id: string };
    const list = await get("owner", `/api/conversations/${c.id}/messages`);
    const view = await get("shared", `/api/shares/${id}/view`);
    for (const res of [list, view]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain(`"chart":{"artifactId":"${part.chart!.artifactId}"`); // what that build is sent
      expect(res.body).toContain('"market":"FX"');
      expect(res.body).toContain('"queried":true');
    }
    for (const messages of [
      z.array(Before306Message).parse((list.json() as { items: unknown }).items),
      Before306SharedView.parse(view.json()).messages,
    ]) {
      const tables = messages.flatMap((m) => m.parts).filter((p) => p.type === "table");
      expect(tables).toHaveLength(1);
      expect(tables[0]).not.toHaveProperty("chart");
      expect(tables[0]!.columns).toEqual(part.columns);
      expect(tables[0]!.rows).toEqual(part.rows);
      // Its sources as that build knows them: the fields added since are dropped, the labels stay.
      const notes = messages.flatMap((m) => m.parts).filter((p) => p.type === "finance_note");
      expect(notes).toHaveLength(2);
      expect(notes[1]!.sources[0]!.label).toBe(queried.sources[0]!.label);
      for (const source of notes.flatMap((n) => n.sources))
        expect(Object.keys(source).sort()).toEqual([
          "asOf",
          "delayed",
          "kind",
          "label",
          "source",
          "timeZone",
        ]);
    }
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
    for (const more of ["sma20", "bollinger"])
      expect(await call(owner, { ...compared, indicators: ["rsi14", "macd", more] })).toBe(
        "finance_bad_input",
      );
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
  ])(
    "C10, C15: `shown` names what is drawn, no more — %s",
    { tags: ["slow"], timeout: 20_000 },
    async (_, rows) => {
      const said = await teller();
      for (const [asked, names] of rows) expect(await said(...asked), asked.join()).toBe(names);
    },
  );

  it(
    "C10, C15: `shown` with too few closes for one: it is not in the chart, and its values are null",
    { tags: ["slow"], timeout: 20_000 },
    async () => {
      const some = await teller(25);
      expect(await some(...EVERY)).toBe(
        ` in the chart (moving averages and ${BANDS_TOLD} over the price, RSI(14) under it)`,
      );
      expect(await some("bollinger", "macd")).toBe(` in the chart (${BANDS_TOLD} over the price)`);
      const few = await teller(16);
      expect(await few(...EVERY)).toBe(" in the chart (RSI(14) under the price)");
      for (const asked of [["bollinger"], ["macd", "sma20"], ["sma20"]]) expect(await few(...asked)).toBe("");
    },
  );

  it("C7 (C10, C17): `shown` on a comparison: a line a symbol under the returns, or a panel a symbol, each indicator once; nothing drawn, nothing named", async () => {
    const both = ["005930", "000660"];
    const drawn = await teller(60, both);
    const RSI_TOLD = "RSI(14) under the returns, a line a symbol";
    expect(await drawn("rsi14")).toBe(` in the chart (${RSI_TOLD})`);
    expect(await drawn("macd", "rsi14")).toBe(
      ` in the chart (${RSI_TOLD}; ${MACD_TOLD} under the returns, a panel a symbol)`,
    );
    const none = await teller(14, both);
    expect(await none("rsi14")).toBe("");
  });
});
