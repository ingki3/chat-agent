import { FINANCE_TOOLS } from "@agentlee/mcp-tools/finance";
import {
  fetchDataset,
  type BuiltArtifacts,
  type ChartInput,
  type FinanceDataset,
} from "../../src/finance/chart.js";
import { FinanceService } from "../../src/finance/service.js";
import { fixtureFinanceWorker } from "../../src/runtime/fake-finance.js";

/**
 * Data sets of the synthetic histories (`fake-finance.ts`), asked on a Saturday, and rows of fixed closes: what the
 * tests of the finance chart that need no app share. No network.
 */

export const SATURDAY = Date.parse("2026-11-14T10:00:00+09:00");
export const service = (now = SATURDAY) =>
  new FinanceService(
    fixtureFinanceWorker(() => now),
    async () => ({ url: "http://127.0.0.1:9", port: 9 }),
    {
      now: () => now,
    },
  );
export const run = (svc: FinanceService) => async (tool: string, input: Record<string, unknown>) =>
  svc.run(
    FINANCE_TOOLS.find((t) => t.name === tool)!,
    input,
  );

export async function dataset(input: ChartInput, now = SATURDAY): Promise<FinanceDataset> {
  const r = await fetchDataset(input, run(service(now)), () => true, now);
  if (!r.ok) throw new Error(r.code);
  return r.data;
}

export const closeMeta = (date: string) => ({
  source: "Yahoo Finance",
  asOf: `${date}T16:00:00-05:00`,
  timeZone: "America/New_York",
  delayed: false,
  kind: "close" as const,
  label: `Yahoo Finance · ${date} 16:00 ET 종가`,
});

/** The drawing without what a day says when pointed at. */
export const noTips = (svg: string) => svg.replace(/<title>[^<]*<\/title>/g, "");

export const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
export const priceRow = (date: string, close: number) => ({
  date,
  open: close,
  high: close,
  low: close,
  close,
  volume: 1,
  meta: closeMeta(date),
});

export const column = (b: BuiltArtifacts, name: string) =>
  b.table.data.rows.map((r) => r[b.table.data.columns.indexOf(name)]);

/** Every URL a call asks, in order. */
export async function asked(input: ChartInput, now = SATURDAY) {
  const urls: string[] = [];
  const fixture = fixtureFinanceWorker(() => now);
  const svc = new FinanceService(
    async (job, proxy) => {
      urls.push(...job.steps.map((s) => s.url));
      return fixture(job, proxy);
    },
    async () => ({ url: "http://127.0.0.1:9", port: 9 }),
    { now: () => now },
  );
  const r = await fetchDataset(input, run(svc), () => true, now);
  return { r, urls };
}
