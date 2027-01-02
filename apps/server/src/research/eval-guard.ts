import { RuntimeFailure, usageReport } from "../runtime/adapter.js";
import type { RuntimeAdapter, RuntimeEvent, StartContext, UsageReport } from "../runtime/adapter.js";
import { costOf, MICROS } from "../usage/prices.js";
import { realClock } from "./clock.js";

/** Of one command (#749); money in whole micro-USD, as the app counts it. */
const MAX_MICROS = 15 * MICROS;
const MAX_MS = 100 * 60_000;
/**
 * USD per million tokens, a cache write at its dearer price (1 hour). `most`: micro-USD a call without and with tools
 * counts as when its usage never came — the dearest one expected.
 */
type Price = { input: string; output: string; cacheRead: string; cacheWrite: string; most: [number, number] };
const PRICES: Record<string, Price> = {
  "claude-opus-5-6": { input: "4", output: "20", cacheRead: "0.2", cacheWrite: "8", most: [5e5, 15e5] },
  "claude-sonnet-5-6": { input: "2", output: "10", cacheRead: "0.1", cacheWrite: "4", most: [2e5, 2e5] },
};

/** What can be counted with: as the app stores it (usage/store.ts). One that is not, and the usage is as good as none. */
const isCount = (v = 0) => Number.isSafeInteger(v) && v >= 0;

/** `timeout`: stopped by its own step's limits; `cancelled`: with the whole command. */
type End = "done" | "failed" | "timeout" | "cancelled" | "usage_limit" | RuntimeFailure["code"];
/** After these nothing more is asked; after the others the command goes on while there is money left. */
const LAST: End[] = ["cancelled", "usage_limit", "runtime_auth", "no_connection", "runtime_policy"];
/** One call that has ended: what was asked (its first line), why it ended, what it counts as. */
export type Call = UsageReport & { step: string; ms: number; end: End; micros: number; guessed: boolean };

/**
 * The runtime as the comparison of two versions uses it. A call is settled once, when it ends, and there alone it is
 * decided why it ended, what it cost and whether anything more is asked. The app's own code knows nothing of it.
 */
export class Guard implements RuntimeAdapter {
  readonly id;
  readonly calls: Call[] = [];
  micros = 0;
  stopped: string | undefined;
  /** Something asked for was not given because of a stop: the question it was for is not taken. */
  unfinished = false;
  private readonly halt = new AbortController();
  readonly signal = this.halt.signal;
  readonly close = realClock.timer(MAX_MS, () => this.stop("time_limit", true));

  constructor(private readonly inner: RuntimeAdapter) {
    this.id = inner.id;
  }
  capabilities = () => this.inner.capabilities();
  resume = () => Promise.reject(new RuntimeFailure("runtime_error"));

  /** The first reason stays. `cut`: what is being asked now ends too. */
  stop(why: string, cut = false): void {
    this.stopped ??= why;
    this.unfinished ||= cut;
    if (cut) this.halt.abort();
  }

  async start(ctx: StartContext) {
    this.unfinished ||= this.stopped !== undefined;
    if (this.stopped) throw new RuntimeFailure("runtime_error");
    const { most, ...price } = PRICES[ctx.model]!;
    const t0 = Date.now();
    let [step, limited, settled] = ["", false, false];
    let used: UsageReport = {};
    // Called by whatever may end a call: its events, an error, the step's stop, the session closed. The first counts.
    const settle = (e?: unknown) => {
      if (settled) return;
      settled = true;
      let end: End = e ? "failed" : "done";
      if (e instanceof RuntimeFailure && LAST.includes(e.code)) end = e.code;
      if (ctx.signal?.aborted) end = this.signal.aborted ? "cancelled" : "timeout";
      if (limited) end = "usage_limit"; // the events of such a call may end as if all were well
      const n = (v?: number) => v ?? null;
      const cache = { cacheReadTokens: n(used.cacheReadTokens), cacheWriteTokens: n(used.cacheWriteTokens) };
      const tokens = { inputTokens: n(used.inputTokens), outputTokens: n(used.outputTokens), ...cache };
      const cost = costOf(tokens, { runtime: this.id, model: ctx.model, ...price });
      const micros = cost ?? most[ctx.tools.length ? 1 : 0];
      this.calls.push({ step, ms: Date.now() - t0, end, micros, guessed: cost === null, ...used });
      this.micros += micros;
      this.unfinished ||= LAST.includes(end);
      if (this.unfinished) this.stop(end);
      else if (this.micros >= MAX_MICROS) this.stop("cost_limit");
    };
    const failed = (e: unknown): never => {
      settle(e);
      throw e;
    };
    const watch = async function* (events: AsyncIterable<RuntimeEvent>) {
      try {
        for await (const ev of events) {
          if (ev.type === "usage") {
            const { costUsd, ...counts } = usageReport(ev);
            used = Object.values(counts).every(isCount) ? { ...counts, costUsd } : {};
          }
          if (ev.type === "limit") limited = true;
          yield ev;
        }
        settle();
      } catch (e) {
        failed(e);
      }
    };
    ctx.signal?.addEventListener("abort", () => settle(), { once: true });
    const session = await this.inner.start(ctx).catch(failed);
    const turn: typeof session.turn = (input) => {
      step = input.text.split("\n", 1)[0]!.slice(0, 40);
      const t = session.turn(input);
      return { events: watch(t.events), interrupt: () => t.interrupt() };
    };
    const close = () => (settle(new Error("not_asked")), session.close());
    return { ...session, turn, close };
  }
}
