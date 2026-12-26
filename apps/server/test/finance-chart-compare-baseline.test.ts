import crypto from "node:crypto";
import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { FinanceChartSpec } from "@agentlee/shared";
import { chartPage, chartSvg, serveVersion } from "../src/artifacts/serve.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { start } from "./helpers/finance-chart-app.js";

/**
 * The comparisons of #402 with RSI as they were before a comparison's MACD could be read: the tool result (its `shown`
 * text too), the table, the stored chart and its drawings, by hash. The file of hashes was written from the code before
 * and is only read here: never regenerated for MACD. As `finance-chart-baseline.test.ts`, in a file of its own because
 * each app leaves its registered secrets behind, which slow the later tests of a file (#407). Synthetic data only.
 */
const BEFORE = new URL("__snapshots__/finance-chart/before-compare-macd-hashes.json", import.meta.url);

describe("the comparisons with RSI of before a comparison's MACD are unchanged (#402 C5, C7)", () => {
  it.each([
    ["five 6mo", { symbols: ["005930", "000660", "005380", "AAPL", "NVDA"], range: "6mo" }],
    ["two 1mo", { symbols: ["AAPL", "005930"], range: "1mo" }],
    ["two 6mo krw", { symbols: ["005930", "AAPL"], range: "6mo", currency: "KRW" }],
  ])("%s: the same bytes by hash", async (name, input) => {
    const { app, f } = await start(new RuntimeRegistry());
    const host = (
      app.mcp! as unknown as { host(): { runTool(n: string, i: unknown, s: unknown): Promise<unknown> } }
    ).host();
    const c = app.conversations!.create(f.users.owner.id);
    const r = (await host.runTool(
      "finance_chart",
      { ...input, chart: "compare", indicators: ["rsi14"] },
      { userId: f.users.owner.id, conversationId: c.id, runId: crypto.randomUUID() },
    )) as { ok: boolean; output: Record<"table" | "chartArtifact", { artifactId: string }> };
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const chart = app.artifacts!.version(r.output.chartArtifact.artifactId, 1)!;
    const spec = JSON.parse(chart.content) as FinanceChartSpec;
    const files = {
      // The artifacts' random ids are the only thing that differs from run to run.
      "result.json": JSON.stringify(r, null, 1).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "<id>"),
      "table.json": app.artifacts!.version(r.output.table.artifactId, 1)!.content,
      "chart.json": chart.content,
      "page.html": chartPage(chart.title, spec),
      "served.html": serveVersion("chart", chart.title, chart.content, { escapeBridge: true })!.body,
      "download.svg": chartSvg(spec),
    };
    const hashes = Object.fromEntries(
      Object.entries(files).map(([file, text]) => [
        file,
        crypto.createHash("sha256").update(text).digest("hex"),
      ]),
    );
    const before = JSON.parse(fs.readFileSync(BEFORE, "utf8")) as Record<string, typeof hashes>;
    expect(hashes).toEqual(before[name]);
  });
});
