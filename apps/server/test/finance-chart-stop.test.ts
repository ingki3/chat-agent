import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { Run } from "@agentlee/shared";
import type { FinanceWorker } from "../src/finance/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { fixtureFinanceWorker } from "../src/runtime/fake-finance.js";
import { SATURDAY, start, waitRun } from "./helpers/finance-chart-app.js";

/**
 * The chart's indicators under the run manager (#402): a stop while the prices are being read, and a call the model did not wait for.
 * The calculation and the drawing are in `finance-chart.test.ts`. No network (`helpers/finance-chart-app.ts`).
 */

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

  // First: five symbols are the most work here, and every app before a test slows it (#407).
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

  it("the first Korean price page held, stopped, let go after the 3 s grace: no new request, nothing stored", async () => {
    const r = await stopWhile({ symbols: ["005930"], range: "1y" }, (u) => u.includes("/price"), 3000);
    expect(r.before).toHaveLength(1);
    expect(r).toMatchObject(NOTHING);
  }, 20_000);

  // Every later request of an RSI chart: the history before it, the trade check, the second US history, the rate. The
  // last two hold the very last request: nothing more to send, and what came is not stored — the trade check is
  // optional (its history would still be a success), the rate is not.
  it.each([
    // A comparison (C17): in the second symbol, and the very last request again. First: the most work, as above.
    [{ symbols: ["005930", "AAPL"], ...RSI }, "range=2y", 9],
    [{ symbols: ["005930", "AAPL"], ...RSI }, "KRW%3DX", 10],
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
});
