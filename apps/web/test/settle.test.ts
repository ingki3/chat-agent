import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InfiniteQueryObserver,
  onlineManager,
  QueryClient,
  QueryObserver,
  type InfiniteData,
} from "@tanstack/react-query";
import type { Conversation, Run } from "@agentlee/shared";
import { conversationChanged, rereadQuery } from "../src/chat/reread.js";
import {
  forgetReadsAfterEnd,
  limitedSignal,
  nextEnding,
  pageSignal,
  readMessagesAfterEnd,
  SETTLE_FIRST_RETRY_MS,
  SETTLE_MAX_RETRY_MS,
  startSettleLoop,
  settleEnd,
  type Ending,
} from "../src/chat/settle.js";

const run = (id: string, endedAt: number | null = null): Run => ({
  id,
  conversationId: "c1",
  assistantMessageId: `m-${id}`,
  status: endedAt === null ? "running" : "done",
  errorCode: null,
  runtime: "claude-code",
  model: "fake",
  effort: null,
  connectionId: null,
  createdAt: 1,
  endedAt,
});

/** The messages the screen holds: the replies' statuses, newest page first like the server's. */
const pages = (...replies: [string, string][]) => ({
  pages: [{ items: replies.map(([id, status]) => ({ id, role: "assistant", status })), nextBefore: null }],
  pageParams: [undefined],
});
type Pages = ReturnType<typeof pages>;

const flush = async (n = 3) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

/**
 * A messages query on screen: the first read answers at once (`first`); each later one waits for `answer`/`fail`
 * (in order), with the request's signal recorded.
 */
function screen(first: Pages, cached: Run | null = run("r1"), pageMs?: number) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["active-run", "c1"], cached);
  const held: { answer: (v: Pages) => void; fail: (e: unknown) => void; signal: AbortSignal }[] = [];
  let reads = 0;
  const observer = new QueryObserver(qc, {
    queryKey: ["messages", "c1"],
    // As the chat screen's: a page read by the settle loop gets its time limit (`pageMs` here, short).
    queryFn: ({ signal: own }) => {
      const { signal, done } = pageSignal(qc, "c1", own, pageMs);
      if (reads++ === 0) return Promise.resolve(first).finally(done);
      return new Promise<Pages>((answer, fail) => {
        held.push({ answer, fail, signal });
        // Like fetch: an aborted request rejects.
        signal.addEventListener("abort", () => fail(signal.reason), { once: true });
      }).finally(done);
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  let arounds = 0;
  const settle = (
    ending: Ending,
    readActiveRun: (c: string, signal: AbortSignal) => Promise<Run | null> = async () => null,
    signal?: AbortSignal,
  ) =>
    settleEnd({
      qc,
      ending,
      signal: signal ?? new AbortController().signal,
      readActiveRun,
      around: () => arounds++,
    });
  const active = () => qc.getQueryData<Run | null>(["active-run", "c1"]);
  return { qc, held, reads: () => reads, unsubscribe, settle, active, arounds: () => arounds };
}

const ofRun1: Ending = { conversationId: "c1", messageId: "m-r1", runId: "r1" };

afterEach(() => {
  vi.useRealTimers();
  onlineManager.setOnline(true);
});

describe("settling a reply's end (#103 review): one way for every sign of an end", () => {
  it("stop and `done` together: one read after the end for both, and the live reply stays until it shows final", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    // The stop answered with an ended run, and the stream's `done`: two signs, the same end.
    const byStop = s.settle(ofRun1);
    const byDone = s.settle(ofRun1);
    await flush();
    expect(s.reads()).toBe(2);
    expect(s.held).toHaveLength(1);
    expect(s.active()?.id).toBe("r1"); // not let go before the read answered
    s.held[0]!.answer(pages(["m-r1", "stopped"]));
    expect(await byStop).toBe("final");
    expect(await byDone).toBe("final");
    expect(s.active()).toBeNull();
    expect(s.reads()).toBe(2);
    s.unsubscribe();
  });

  it("a read after the end that still shows it unfinished, and no run: the live reply stays; the next try settles it", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const first = s.settle(ofRun1);
    await flush();
    s.held[0]!.answer(pages(["m-r1", "streaming"]));
    expect(await first).toBe("unfinished");
    expect(s.active()?.id).toBe("r1");
    expect(s.arounds()).toBe(0);
    const second = s.settle(ofRun1);
    await flush();
    s.held[1]!.answer(pages(["m-r1", "complete"]));
    expect(await second).toBe("final");
    expect(s.active()).toBeNull();
    expect(s.arounds()).toBe(1);
    s.unsubscribe();
  });

  it("no run followed, an unfinished reply (sent from another tab): the run found is followed, its reply read in", async () => {
    // The screen read "no run", then another tab sent: the reply is pending, its run running.
    const s = screen(pages(["m-r2", "pending"]), null);
    await flush();
    const p = s.settle({ conversationId: "c1", messageId: "m-r2", runId: null }, async () => run("r2"));
    await flush();
    s.held[0]!.answer(pages(["m-r2", "pending"]));
    expect(await p).toBe("running");
    expect(s.active()?.id).toBe("r2");
    await flush();
    expect(s.reads()).toBe(3); // the messages are read again (its reply joins the list)
    s.unsubscribe();
  });

  it("a stream closed without `done`, the run's state unreadable: kept, tried again, settled once the reply is final", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const failing = async (): Promise<Run | null> => {
      throw Object.assign(new Error("offline"), { status: 0 });
    };
    const first = s.settle(ofRun1, failing);
    await flush();
    s.held[0]!.answer(pages(["m-r1", "streaming"]));
    await expect(first).rejects.toThrow();
    expect(s.active()?.id).toBe("r1");
    // Saved as complete, but the run's end still unreadable: kept (busy until it is read, #141).
    const second = s.settle(ofRun1, failing);
    await flush();
    s.held[1]!.answer(pages(["m-r1", "complete"]));
    await expect(second).rejects.toThrow();
    expect(s.active()?.id).toBe("r1");
    const third = s.settle(ofRun1);
    await flush();
    s.held[2]!.answer(pages(["m-r1", "complete"]));
    expect(await third).toBe("final");
    expect(s.active()).toBeNull();
    s.unsubscribe();
  });

  it("a failed read keeps the live reply; the next try reads again", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const first = s.settle(ofRun1);
    await flush();
    s.held[0]!.fail(new Error("500"));
    await expect(first).rejects.toThrow();
    expect(s.active()?.id).toBe("r1");
    const second = s.settle(ofRun1);
    await flush();
    expect(s.reads()).toBe(3);
    s.held[1]!.answer(pages(["m-r1", "complete"]));
    expect(await second).toBe("final");
    s.unsubscribe();
  });

  it("saved as final but the run not read as ended yet: still busy (the server refuses a send until then, #141)", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const first = s.settle(ofRun1, async () => run("r1"));
    await flush();
    s.held[0]!.answer(pages(["m-r1", "complete"]));
    expect(await first).toBe("unfinished");
    expect(s.active()?.id).toBe("r1");
    // Its state unreadable: still kept (a failed read is tried again, never cleared on a guess).
    const failing = s.settle(ofRun1, async () => {
      throw new Error("500");
    });
    await flush();
    s.held[1]!.answer(pages(["m-r1", "complete"]));
    await expect(failing).rejects.toThrow();
    expect(s.active()?.id).toBe("r1");
    // Read as ended: let go, with the answer read.
    const ended = s.settle(ofRun1, async () => run("r1", 5));
    await flush();
    s.held[2]!.answer(pages(["m-r1", "complete"]));
    expect(await ended).toBe("final");
    expect(s.active()?.endedAt).toBe(5);
    s.unsubscribe();
  });

  it("the run's state read hangs: given up by its own time limit and the leave signal (tried again), the live reply kept", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    let seen: AbortSignal | undefined;
    const hung = (_c: string, signal: AbortSignal) =>
      new Promise<Run | null>((_, reject) => {
        seen = signal;
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const ac = new AbortController();
    const p = s.settle(ofRun1, hung, ac.signal);
    await flush();
    s.held[0]!.answer(pages(["m-r1", "complete"]));
    await flush();
    expect(seen?.aborted).toBe(false);
    ac.abort(); // the conversation left: the read goes with it (a hang ends the same way, by its time limit)
    expect(await p.catch(() => "rejected")).toBe("rejected");
    expect(seen?.aborted).toBe(true);
    expect(s.active()?.id).toBe("r1");
    s.unsubscribe();
  });

  it("the conversation gone (404): nothing to wait for — let go", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const p = s.settle(ofRun1);
    await flush();
    s.held[0]!.fail(Object.assign(new Error("not found"), { status: 404 }));
    expect(await p).toBe("final");
    expect(s.active()).toBeNull();
    s.unsubscribe();
  });

  it("a run taken up meanwhile (a send here) is never overwritten by a late settle", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const p = s.settle(ofRun1);
    await flush();
    s.qc.setQueryData(["active-run", "c1"], run("r2"));
    s.held[0]!.answer(pages(["m-r1", "complete"]));
    expect(await p).toBe("running");
    expect(s.active()?.id).toBe("r2");
    expect(s.arounds()).toBe(0);
    s.unsubscribe();
  });

  it("a settle for a conversation left (aborted) applies nothing", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const ac = new AbortController();
    const p = s.settle(ofRun1, undefined, ac.signal);
    await flush();
    ac.abort();
    s.held[0]!.answer(pages(["m-r1", "complete"]));
    expect(await p).toBe("unfinished");
    expect(s.active()?.id).toBe("r1");
    s.unsubscribe();
  });
});

describe("the read after an end: a real new read, never one that cannot answer (#103 review)", () => {
  it("a first read sent before the end and still on its way is not what it waits for", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let answerFirst!: (v: Pages) => void;
    let reads = 0;
    const unsubscribe = new QueryObserver(qc, {
      queryKey: ["messages", "c1"],
      queryFn: () =>
        reads++ === 0
          ? new Promise<Pages>((r) => (answerFirst = r))
          : Promise.resolve(pages(["m-r1", "complete"])),
    }).subscribe(() => {});
    await flush();
    // A plain invalidate joins it (TanStack cancels an in-flight read only when there is data): the original bug.
    void qc.invalidateQueries({ queryKey: ["messages", "c1"] });
    await flush();
    expect(reads).toBe(1);
    const p = readMessagesAfterEnd(qc, "c1", "m-r1");
    await flush();
    answerFirst(pages(["m-r1", "streaming"]));
    await p;
    expect(reads).toBe(2);
    expect(qc.getQueryData<Pages>(["messages", "c1"])?.pages[0]!.items[0]!.status).toBe("complete");
    unsubscribe();
  });

  it("rereadQuery sends a new read too (a send's read of its new messages)", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let reads = 0;
    let answerFirst!: (v: string) => void;
    const unsubscribe = new QueryObserver(qc, {
      queryKey: ["messages", "c1"],
      queryFn: () =>
        reads++ === 0 ? new Promise<string>((r) => (answerFirst = r)) : Promise.resolve("after"),
    }).subscribe(() => {});
    await flush();
    const p = rereadQuery(qc, ["messages", "c1"]);
    await flush();
    expect(reads).toBe(2);
    answerFirst("before");
    await p;
    expect(qc.getQueryData(["messages", "c1"])).toBe("after");
    unsubscribe();
  });

  it("a change of a conversation: of its answer only what was changed is taken, over any read from before it, and it is read again (#724)", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const queryKey = ["conversation", "c1"];
    const now = () => qc.getQueryData(queryKey);
    const before = { id: "c1", kind: "normal", researchMode: false, settings: "A" };
    const answer = { ...before, settings: "B" } as unknown as Conversation;
    // Nothing read of it: the answer is all there is to show, until it is read.
    await conversationChanged(qc, answer, ["settings"]);
    expect([now(), qc.getQueryState(queryKey)?.isInvalidated]).toEqual([answer, true]);
    // Its screen left while it was being read: that late answer does not come over it either.
    let late!: (v: unknown) => void;
    const left = qc.fetchQuery({ queryKey, queryFn: () => new Promise<unknown>((r) => (late = r)) });
    left.catch(() => {});
    await flush();
    await conversationChanged(qc, { ...answer, settings: "C" } as never, ["settings"]);
    late(before);
    await flush();
    expect([now(), qc.getQueryState(queryKey)?.isInvalidated]).toEqual([{ ...answer, settings: "C" }, true]);
    qc.clear();
    const asked: { yes: (v: unknown) => void; no: (e: unknown) => void }[] = [];
    const unsubscribe = new QueryObserver(qc, {
      queryKey,
      queryFn: () => new Promise<unknown>((yes, no) => asked.push({ yes, no })),
    }).subscribe(() => {});
    await flush();
    asked[0]!.yes(before);
    await flush();
    // A meeting began since the answer was made; a read from before both is still on its way.
    const meeting = { ...before, kind: "meeting", meetingCardSeq: 3 };
    qc.setQueryData(queryKey, meeting);
    void qc.invalidateQueries({ queryKey });
    await flush();
    expect(asked).toHaveLength(2);
    await conversationChanged(qc, answer, ["settings"]);
    await flush();
    expect([now(), asked.length]).toEqual([{ ...meeting, settings: "B" }, 3]);
    asked[1]!.yes(before);
    await flush();
    expect(now()).toEqual({ ...meeting, settings: "B" });
    // That read fails: what was set stays. One answered: as the server has it.
    asked[2]!.no(new Error("no"));
    await flush();
    expect(now()).toEqual({ ...meeting, settings: "B" });
    await conversationChanged(qc, { ...answer, researchMode: true } as Conversation, ["researchMode"]);
    await flush();
    expect(now()).toEqual({ ...meeting, settings: "B", researchMode: true });
    asked.at(-1)!.yes({ ...meeting, settings: "C", researchMode: true });
    await flush();
    expect(now()).toEqual({ ...meeting, settings: "C", researchMode: true });
    unsubscribe();
  });

  it("rereadQuery says whether the list was read: not one failed, cut off by another read or put off offline (#645)", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const key = ["messages", "c1"];
    const asked: { yes: (v: string) => void; no: (e: unknown) => void }[] = [];
    const unsubscribe = new QueryObserver(qc, {
      queryKey: key,
      queryFn: () => new Promise<string>((yes, no) => asked.push({ yes, no })),
    }).subscribe(() => {});
    await flush();
    asked[0]!.yes("old");
    await flush();
    const read = async (then: () => unknown) => {
      const p = rereadQuery(qc, key);
      await flush();
      await then();
      return p;
    };
    expect(await read(() => asked.at(-1)!.yes("old"))).toBe(true);
    expect(await read(() => qc.cancelQueries({ queryKey: key }))).toBe(false);
    expect(await read(() => asked.at(-1)!.no(new Error("no")))).toBe(false);
    // One asked for meanwhile, in its place: that one's answer counts.
    const again = async (answer: string) => {
      void qc.invalidateQueries({ queryKey: key });
      await flush();
      asked.at(-1)!.yes(answer);
    };
    expect(await read(() => again("new"))).toBe(true);
    expect(qc.getQueryData(key)).toBe("new");
    // Taken over twice: not waited for to the last one — not read, as far as this one knows; the list has it all the same.
    const twice = async () => {
      void qc.invalidateQueries({ queryKey: key });
      await flush();
      await again("newest");
    };
    expect(await read(twice)).toBe(false);
    await flush();
    expect(qc.getQueryData(key)).toBe("newest");
    onlineManager.setOnline(false);
    try {
      expect(await read(() => {})).toBe(false);
    } finally {
      onlineManager.setOnline(true);
    }
    unsubscribe();
  });

  it("a hung page request fails by its own time limit (the shared read does not stay pinned): the next try reads again", async () => {
    const s = screen(pages(["m-r1", "streaming"]), run("r1"), 50);
    await flush();
    const p = readMessagesAfterEnd(s.qc, "c1", "m-r1");
    await expect(p).rejects.toBeDefined();
    const again = readMessagesAfterEnd(s.qc, "c1", "m-r1");
    expect(again).not.toBe(p);
    await flush();
    expect(s.reads()).toBe(3);
    s.held[1]!.answer(pages(["m-r1", "complete"]));
    await again;
    s.unsubscribe();
  });

  it("a long conversation read page by page is not cut short as a whole: each page has its own limit", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    type Page = { items: { id: string; role: string; status: string }[]; nextBefore: number | null };
    const page = (n: number): Page => ({
      items: [{ id: `m${n}`, role: "assistant", status: "complete" }],
      nextBefore: n > 1 ? n - 1 : null,
    });
    let slow = false;
    let reads = 0;
    const observer = new InfiniteQueryObserver<Page, Error, InfiniteData<Page>, string[], number>(qc, {
      queryKey: ["messages", "c1"],
      // A page answers in 60 ms once slow; the limit is 100 ms a page — the 5 pages take 300 ms in all.
      queryFn: ({ pageParam, signal }) => {
        reads++;
        const { signal: s, done } = pageSignal(qc, "c1", signal, 100);
        return new Promise<Page>((resolve, reject) => {
          const t = setTimeout(() => resolve(page(pageParam)), slow ? 60 : 0);
          s.addEventListener("abort", () => (clearTimeout(t), reject(s.reason)), { once: true });
        }).finally(done);
      },
      initialPageParam: 5,
      getNextPageParam: (last) => last.nextBefore ?? undefined,
    });
    const unsubscribe = observer.subscribe(() => {});
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 4; i++) await observer.fetchNextPage();
    expect(qc.getQueryData<InfiniteData<Page>>(["messages", "c1"])?.pages).toHaveLength(5);
    slow = true;
    reads = 0;
    await readMessagesAfterEnd(qc, "c1", "m5");
    expect(reads).toBe(5);
    unsubscribe();
  });

  it("the screen gone while the read is on its way: the request is cancelled (its signal), the read rejects and is forgotten", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    const p = readMessagesAfterEnd(s.qc, "c1", "m-r1");
    const settled = p.then(
      () => "resolved",
      () => "rejected",
    );
    await flush();
    expect(s.held[0]!.signal.aborted).toBe(false);
    s.unsubscribe();
    forgetReadsAfterEnd(s.qc, "c1");
    await flush();
    expect(s.held[0]!.signal.aborted).toBe(true);
    expect(await settled).toBe("rejected");
    // A later try (the screen back) is a new read of its own.
    expect(readMessagesAfterEnd(s.qc, "c1", "m-r1")).not.toBe(p);
  });

  it("offline (the read paused): never taken as read — given up at once (tried again later); the cache still shows the old reply", async () => {
    const s = screen(pages(["m-r1", "streaming"]));
    await flush();
    onlineManager.setOnline(false);
    await expect(readMessagesAfterEnd(s.qc, "c1", "m-r1")).rejects.toThrow(/paused/);
    expect(s.reads()).toBe(1); // no read was sent
    expect(s.qc.getQueryData<Pages>(["messages", "c1"])?.pages[0]!.items[0]!.status).toBe("streaming");
    s.unsubscribe();
  });
});

describe("which end to settle (#103 review): keyed by run", () => {
  const e = (runId: string | null, messageId = `m-${runId}`): Ending => ({
    conversationId: "c1",
    messageId,
    runId,
  });
  it("a late sign of a run no longer followed (an earlier run's stop answer) is ignored", () => {
    expect(nextEnding(e("B"), e("A"), "B")).toEqual(e("B"));
    expect(nextEnding(null, e("A"), "B")).toBeNull();
  });
  it("the followed run's own end replaces an older attempt", () => {
    expect(nextEnding(e("A"), e("B"), "B")).toEqual(e("B"));
  });
  it("signs of the same end are one; a sign without a run never replaces one in progress", () => {
    const cur = e("B");
    expect(nextEnding(cur, e("B"), "B")).toBe(cur);
    expect(nextEnding(cur, e(null, "m-x"), "B")).toBe(cur);
    expect(nextEnding(null, e(null, "m-x"), null)).toEqual(e(null, "m-x"));
  });
  it("another conversation's attempt is replaced (that conversation was left)", () => {
    const other = { conversationId: "c0", messageId: "m", runId: "Z" };
    expect(nextEnding(other, e("B"), "B")).toEqual(e("B"));
  });
});

describe("time limits only where the settle loop reads, and without AbortSignal.any (#103 review)", () => {
  it("limitedSignal works with AbortSignal.any and AbortSignal.timeout missing (iOS 16.4–17.x): limit and leave", async () => {
    const any = (AbortSignal as { any?: unknown }).any;
    const timeout = (AbortSignal as { timeout?: unknown }).timeout;
    delete (AbortSignal as { any?: unknown }).any;
    delete (AbortSignal as { timeout?: unknown }).timeout;
    try {
      const timed = limitedSignal(undefined, 30);
      await new Promise((r) => setTimeout(r, 60));
      expect(timed.signal.aborted).toBe(true);
      const leave = new AbortController();
      const left = limitedSignal(leave.signal, 10_000);
      expect(left.signal.aborted).toBe(false);
      leave.abort();
      expect(left.signal.aborted).toBe(true);
      left.done();
      const kept = limitedSignal(undefined, 30);
      kept.done(); // over in time: the timer is dropped
      await new Promise((r) => setTimeout(r, 60));
      expect(kept.signal.aborted).toBe(false);
    } finally {
      (AbortSignal as { any?: unknown }).any = any;
      (AbortSignal as { timeout?: unknown }).timeout = timeout;
    }
  });

  it("a normal read keeps TanStack's signal as it is: a slow first page loads; the same slowness fails only in a settle read", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let seen: AbortSignal | undefined;
    let own: AbortSignal | undefined;
    const unsubscribe = new QueryObserver(qc, {
      queryKey: ["messages", "c1"],
      queryFn: ({ signal }) => {
        own = signal;
        const p = pageSignal(qc, "c1", signal, 50);
        seen = p.signal;
        return new Promise<Pages>((resolve, reject) => {
          const t = setTimeout(() => resolve(pages(["m-r1", "complete"])), 100);
          p.signal.addEventListener("abort", () => (clearTimeout(t), reject(p.signal.reason)), {
            once: true,
          });
        }).finally(p.done);
      },
    }).subscribe(() => {});
    await new Promise((r) => setTimeout(r, 150));
    expect(seen).toBe(own); // unchanged
    expect(qc.getQueryState(["messages", "c1"])?.status).toBe("success");
    await expect(readMessagesAfterEnd(qc, "c1", "m-r1")).rejects.toBeDefined();
    expect(seen).not.toBe(own); // the settle read's own, limited
    unsubscribe();
  });
});

describe("the settle loop: backoff, one try at a time, a poke checks at once (#103 review)", () => {
  afterEach(() => vi.useRealTimers());

  it("waits 2 s, then doubling up to 30 s; a poke while waiting tries at once and starts the backoff over", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const at: number[] = [];
    const t0 = Date.now();
    let result: "unfinished" | "final" = "unfinished";
    let ended: string | undefined;
    const loop = startSettleLoop(
      async () => {
        at.push(Date.now() - t0);
        return result;
      },
      (r) => (ended = r),
    );
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 6; i++) await vi.advanceTimersByTimeAsync(SETTLE_MAX_RETRY_MS);
    // 0, +2, +4, +8, +16, +30, +30 …
    const gaps = at.slice(1).map((v, i) => v - at[i]!);
    expect(gaps.slice(0, 5)).toEqual([SETTLE_FIRST_RETRY_MS, 4000, 8000, 16_000, SETTLE_MAX_RETRY_MS]);
    const n = at.length;
    result = "final";
    loop.poke(); // a stop answered with the ended run: no waiting out the 30 s
    await vi.advanceTimersByTimeAsync(0);
    expect(at).toHaveLength(n + 1);
    expect(ended).toBe("final");
    loop.stop();
  });

  it("a poke during a try (it may have read before the stop) is followed by another try at once", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let release!: () => void;
    let tries = 0;
    const loop = startSettleLoop(
      () => {
        tries++;
        if (tries === 1) return new Promise<"unfinished">((r) => (release = () => r("unfinished")));
        return Promise.resolve("final" as const);
      },
      () => {},
    );
    await vi.advanceTimersByTimeAsync(0);
    loop.poke();
    expect(tries).toBe(1); // never two at once
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(tries).toBe(2); // at once, not after the backoff
    loop.stop();
  });

  it("stopped: no try after it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let tries = 0;
    const loop = startSettleLoop(
      async () => (tries++, "unfinished"),
      () => {},
    );
    await vi.advanceTimersByTimeAsync(0);
    loop.stop();
    loop.poke();
    await vi.advanceTimersByTimeAsync(SETTLE_MAX_RETRY_MS * 3);
    expect(tries).toBe(1);
  });
});

describe("an older page fetched during the read after an end (#103 review)", () => {
  it("cuts that read short: not taken as read (the newest page was not read) — rejected, tried again", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    type Page = { items: { id: string; role: string; status: string }[]; nextBefore: number | null };
    let newest: (p: Page) => void = () => {};
    let refetching = false;
    const observer = new InfiniteQueryObserver<Page, Error, InfiniteData<Page>, string[], number | undefined>(
      qc,
      {
        queryKey: ["messages", "c1"],
        queryFn: ({ pageParam }) => {
          if (pageParam === undefined && refetching) return new Promise<Page>((r) => (newest = r)); // the read after the end: held
          return Promise.resolve(
            pageParam === undefined
              ? { items: [{ id: "m-r1", role: "assistant", status: "streaming" }], nextBefore: 1 }
              : { items: [{ id: "m-old", role: "assistant", status: "complete" }], nextBefore: null },
          );
        },
        initialPageParam: undefined,
        getNextPageParam: (last) => last.nextBefore ?? undefined,
      },
    );
    const unsubscribe = observer.subscribe(() => {});
    await flush();
    refetching = true;
    const p = readMessagesAfterEnd(qc, "c1", "m-r1");
    await flush();
    // The older page arrives (it cancels the refetch; the data is updated by it) …
    await observer.fetchNextPage();
    newest({ items: [{ id: "m-r1", role: "assistant", status: "complete" }], nextBefore: 1 });
    // … but the newest page after the end was never read: no answer from it is taken.
    await expect(p).rejects.toThrow(/superseded|not_read/);
    const pagesNow = qc.getQueryData<InfiniteData<Page>>(["messages", "c1"])!.pages;
    expect(pagesNow[0]!.items[0]!.status).toBe("streaming");
    // The next try reads it.
    refetching = false;
    await readMessagesAfterEnd(qc, "c1", "m-r1");
    unsubscribe();
  });
});

describe("the settle loop once settled (#103 review)", () => {
  it("is finished before its callback: a poke from it (or a late stop answer) starts nothing", async () => {
    let tries = 0;
    let loop: { poke: () => void; stop: () => void } | undefined = undefined;
    loop = startSettleLoop(
      async () => (tries++, "final" as const),
      () => loop?.poke(),
    );
    await flush();
    loop.poke();
    await flush();
    expect(tries).toBe(1);
  });
});
