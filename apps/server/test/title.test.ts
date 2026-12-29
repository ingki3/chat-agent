import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TITLE } from "../src/conversations/store.js";
import { cleanTitle, TITLE_MARKER, wantsTitle } from "../src/conversations/title.js";
import { realClock } from "../src/research/clock.js";
import { defaultScript, type FakeScript } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { runEvents, usageRecords } from "../src/db/schema.js";
import { begin, start as startResearch, statusIs } from "./helpers/research.js";
import { start } from "./helpers/runs-app.js";

/**
 * A conversation's title from its first question (#557, FR-2.2) on the FakeRuntime: when it is asked for, what is
 * sent, what is stored and who wins, what stops it. The model and the connection it runs on: context.test.ts.
 */

const Q = "삼성전자와 AAPL 6개월 비교하면서 RSI와 MACD도 보여줘";
const T = "삼성전자와 AAPL 지표 비교";
/** Answers the question at once and a title request with `title` after `ms`. */
const script =
  (title: string, ms = 0, answer: ReturnType<FakeScript> = [{ text: "답" }]): FakeScript =>
  (input) =>
    input.text.startsWith(TITLE_MARKER)
      ? [{ delayMs: ms }, { text: title }, { usage: { inputTokens: 300, outputTokens: 12 } }]
      : answer;
const until = async (f: () => boolean) => {
  for (let i = 0; i < 300 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(f()).toBe(true);
};
const idle = (ms = 80) => new Promise((r) => setTimeout(r, ms));
type App = Awaited<ReturnType<typeof start>>;
/** How many titles were asked for. */
const asks = (t: App) => t.fake.turnLog.filter((x) => x.input.startsWith(TITLE_MARKER)).length;
/** Replaces what one-off sessions (here: the title's) do when they open. */
const titleSession = (t: App, over: (s: Awaited<ReturnType<App["fake"]["start"]>>) => object) => {
  const real = t.fake.start.bind(t.fake);
  t.fake.start = async (ctx) => {
    const s = await real(ctx);
    return ctx.ephemeral ? { ...s, ...over(s) } : s;
  };
};

describe("a title from the first question (#557)", () => {
  it("replaces the question, keeps the list's order, and is a usage row of its own", async () => {
    const t = await start({ script: script(T, 60) });
    const c = t.conversation();
    const title = () => t.app.conversations!.get(c.id)!.title;
    const r = (await t.send(c.id, Q)).json();
    expect(title()).toBe(Q);
    const run = await t.waitRun(r.run.id);
    const at = t.app.conversations!.get(c.id)!.updatedAt;
    await until(() => title() === T);
    expect(run.status).toBe("done");
    expect(t.app.conversations!.get(c.id)).toMatchObject({ updatedAt: at, titleSource: "auto" });
    expect(
      t.db
        .select()
        .from(usageRecords)
        .all()
        .map((u) => [u.runId, u.purpose, u.conversationId])
        .sort(),
    ).toEqual([[`title:${r.run.id}`, "title", c.id]]);
    expect(asks(t)).toBe(1);
    expect(t.fake.contexts.find((x) => x.systemPrompt.includes("제목"))).toMatchObject({
      tools: [],
      history: [],
      ephemeral: true,
    });
    // Once only: the next message asks for no other.
    await t.waitRun((await t.send(c.id, "그럼 하이닉스도 같은 조건으로 넣어서 다시 보여줘")).json().run.id);
    await idle();
    expect(asks(t)).toBe(1);
  });

  it("the answer never waits for it: its first text is out before the title's session opens, its end before that is over", async () => {
    const t = await start({ script: script(T, 0, [{ text: "답" }, { delayMs: 40 }, { text: "변" }]) });
    const sent = () =>
      t.db
        .select()
        .from(runEvents)
        .all()
        .filter((e) => (e.data as { type: string }).type === "delta").length;
    let atOpen: number | undefined;
    const real = t.fake.start.bind(t.fake);
    t.fake.start = async (ctx) => {
      if (!ctx.ephemeral) return real(ctx);
      atOpen = sent();
      await new Promise<never>((_, no) =>
        ctx.signal!.addEventListener("abort", () => no(new Error("stopped"))),
      );
      throw new Error("unreachable");
    };
    const c = t.conversation();
    const run = await t.waitRun((await t.send(c.id, Q)).json().run.id);
    expect([run.status, atOpen, t.app.conversations!.get(c.id)!.title]).toEqual(["done", 1, Q]);
  });

  it("the fake runtime of development gives none unless the question names it", async () => {
    const t = await start({ script: defaultScript });
    const store = t.app.conversations!;
    const [a, b] = [t.conversation(), t.conversation()];
    await t.waitRun((await t.send(a.id, Q)).json().run.id);
    await t.waitRun((await t.send(b.id, `${Q} (제목: 짧은 이름)`)).json().run.id);
    await until(() => store.get(b.id)!.title === "짧은 이름");
    expect([asks(t), store.get(a.id)!.title]).toEqual([2, Q]);
  });

  it("a conversation begun with 깊이 조사 asks for none, nor does the question after it", async () => {
    const t = await startResearch();
    const text = "10월 반도체 수출이 왜 늘었는지 깊이 조사해 줘";
    const { conversationId, job } = await begin(t, text);
    await statusIs(t.app, job.id, "awaiting_approval");
    const cancel = await t.api(t.f.cookies.owner, "POST", `/api/research/${job.id}/cancel`, {});
    expect(cancel.statusCode, cancel.body).toBeLessThan(300);
    const sent = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${conversationId}/messages`, {
      text: Q,
    });
    expect(sent.statusCode, sent.body).toBeLessThan(300);
    await until(() => !!t.app.runs!.get(sent.json().run.id)?.endedAt);
    await idle();
    expect(t.app.runs!.get(sent.json().run.id)!.status).toBe("done");
    expect(t.counting.turns.filter((x) => x.startsWith(TITLE_MARKER))).toEqual([]);
    expect(t.app.conversations!.get(conversationId)!.title).toBe(text);
  });

  it("leaves what it must not touch: short questions, given names, a rename meanwhile, a delete", async () => {
    const t = await start({ script: script(T, 60) });
    const store = t.app.conversations!;
    const c1 = t.conversation();
    await t.waitRun((await t.send(c1.id, "안녕")).json().run.id);
    const c2 = store.create(t.f.users.owner.id, { title: "아침 브리핑", kind: "schedule" });
    await t.waitRun((await t.send(c2.id, Q)).json().run.id);
    // Not a normal conversation, whatever its title is.
    const c5 = store.create(t.f.users.owner.id, { kind: "schedule" });
    expect(c5.titleSource).toBe("auto");
    await t.waitRun((await t.send(c5.id, Q)).json().run.id);
    await idle();
    expect([store.get(c1.id)!.title, store.get(c2.id)!.title, asks(t)]).toEqual(["안녕", "아침 브리핑", 0]);
    const c3 = t.conversation();
    await t.waitRun((await t.send(c3.id, Q)).json().run.id);
    store.rename(c3.id, "내 이름");
    const c4 = t.conversation();
    await t.waitRun((await t.send(c4.id, Q)).json().run.id);
    store.delete(c4.id);
    expect(await t.app.runs!.quiet(c4.id)).toBe(true);
    await idle(150);
    expect([store.get(c3.id)!.title, store.get(c4.id)]).toEqual(["내 이름", undefined]);
  });

  it.each<[string, ReturnType<FakeScript>]>([
    ["a limit", [{ limit: "한도" }]],
    ["a limit with its usage", [{ usage: { inputTokens: 1 } }, { limit: "한도" }]],
    ["reasoning, then a failure", [{ reasoning: "생각" }, { fail: "x" }]],
    ["blank text, then a failure", [{ text: " " }, { fail: "x" }]],
  ])("asks for none when the answer never began (%s), nor when it is made again", async (_, first) => {
    let fail = true;
    const t = await start({ script: (i, m, l) => (fail ? first : script(T, 20)(i, m, l)) });
    const c = t.conversation();
    const r = (await t.send(c.id, Q)).json();
    expect((await t.waitRun(r.run.id)).status).toBe("failed");
    fail = false;
    const again = await t.mom.post(`/api/conversations/${c.id}/messages/${r.assistant.id}/regenerate`);
    await t.waitRun(again.json().run.id);
    await idle();
    expect([asks(t), t.app.conversations!.get(c.id)!.title]).toEqual([0, Q]);
  });

  it("begins with a tool too; a stop or a name before the answer began wins", async () => {
    const wait: ReturnType<FakeScript> = [{ reasoning: "생각" }, { delayMs: 60 }, { text: "답" }];
    const t = await start({ script: script(T, 0, wait) });
    const store = t.app.conversations!;
    const c1 = t.conversation();
    const r1 = (await t.send(c1.id, Q)).json();
    await idle(20);
    store.rename(c1.id, "내 이름");
    await t.waitRun(r1.run.id);
    const c2 = t.conversation();
    const r2 = (await t.send(c2.id, Q)).json();
    await idle(20);
    await t.app.runs!.interrupt(r2.run.id);
    await t.waitRun(r2.run.id);
    await idle(120);
    expect([asks(t), store.get(c1.id)!.title, store.get(c2.id)!.title]).toEqual([0, "내 이름", Q]);
    const u = await start({ script: script(T, 0, [{ tool: "x", ms: 100 }, { text: "답" }]) });
    const c3 = u.conversation();
    const r3 = (await u.send(c3.id, Q)).json();
    await until(() => asks(u) === 1);
    expect((await u.mom.get(`/api/runs/${r3.run.id}`)).json().endedAt).toBeNull();
    await u.waitRun(r3.run.id);
  });

  it("a later question with the same beginning never names a shared conversation", async () => {
    const same = "이번 달 가계부를 정리해 줘. ";
    const t = await start({
      script: (i) =>
        i.text.startsWith(TITLE_MARKER)
          ? [{ text: i.text.includes("사적") ? "사적 내용" : "" }]
          : [{ text: "답" }],
    });
    const c = t.conversation();
    const r = (await t.send(c.id, `${same}표로 보여 줘`)).json();
    await t.waitRun(r.run.id);
    await idle();
    expect(asks(t)).toBe(1);
    const share = await t.mom.post(`/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "snapshot",
      boundaryMessageId: r.assistant.id,
    });
    expect(share.statusCode).toBeLessThan(300);
    await t.waitRun((await t.send(c.id, `${same}사적인 지출도 넣어 줘`)).json().run.id);
    await idle();
    expect(asks(t)).toBe(1);
    const seen = await t.as(t.f.cookies.shared).get("/api/shared-with-me");
    expect(seen.body).toContain("이번 달 가계부");
    expect(seen.body).not.toContain("사적");
  });

  it("only the conversation's first message names it, for whoever it is shared with too", async () => {
    const t = await start({ script: script(T) });
    const store = t.app.conversations!;
    const c = t.conversation();
    store.append(c.id, { role: "user", parts: [] });
    const reply = store.append(c.id, { role: "assistant", parts: [{ type: "text", text: "답" }] });
    const share = await t.mom.post(`/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "snapshot",
      boundaryMessageId: reply.id,
    });
    expect(share.statusCode, share.body).toBeLessThan(300);
    await t.waitRun((await t.send(c.id, Q)).json().run.id);
    await idle();
    expect([asks(t), store.get(c.id)!.title]).toEqual([0, DEFAULT_TITLE]);
    const shared = t.as(t.f.cookies.shared);
    const list = await shared.get("/api/shared-with-me");
    const view = await shared.get(`/api/shares/${share.json().id}/view`);
    expect([list.statusCode, view.statusCode]).toEqual([200, 200]);
    for (const seen of [list.body, view.body]) {
      expect(seen).toContain(DEFAULT_TITLE);
      expect(seen).not.toContain("AAPL");
    }
  });

  it("a first question edited meanwhile: neither its title nor another one is stored", async () => {
    const t = await start({ script: script(T, 150) });
    const c = t.conversation();
    const r = (await t.send(c.id, Q)).json();
    await t.waitRun(r.run.id);
    await until(() => asks(t) === 1);
    const e = await t.mom.post(`/api/conversations/${c.id}/messages/${r.message.id}/edit`, {
      lastSeq: 9999,
      text: "다른 회사 두 곳의 배당 수익률을 표로 정리해서 보여줘",
    });
    await t.waitRun(e.json().run.id);
    await idle(250);
    expect([asks(t), t.app.conversations!.get(c.id)!.title]).toEqual([1, Q]);
  });

  it.each<[string, ReturnType<FakeScript>]>([
    ["a limit", [{ limit: "한도" }]],
    ["a login refused", [{ fail: "x", code: "runtime_auth" }]],
    ["no usage reported", [{ text: T }]],
  ])("the title's own end (%s) is only its own", async (name, title) => {
    const t = await start({
      script: (i) => (i.text.startsWith(TITLE_MARKER) ? title : [{ text: "답" }, { delayMs: 60 }]),
    });
    const c = t.conversation();
    const run = await t.waitRun((await t.send(c.id, Q)).json().run.id);
    await idle();
    expect([run.status, run.errorCode, asks(t)]).toEqual(["done", null, 1]);
    expect(t.app.conversations!.get(c.id)!.title).toBe(name === "no usage reported" ? T : Q);
    expect(t.db.select().from(usageRecords).all()).toEqual([]);
  });

  it("sends the question's first 2,000 characters, masked before the cut", async () => {
    const secret = "잘리는비밀값98765";
    const t = await start({
      script: (i, m, l) => {
        knownSecrets.add(secret); // registered once the question is stored
        return script(T)(i, m, l);
      },
    });
    const c = t.conversation();
    const text = `${"가".repeat(1995)}${secret} 뒤`;
    await t.waitRun((await t.send(c.id, text)).json().run.id);
    await until(() => asks(t) === 1);
    const sent = t.fake.turnLog.find((x) => x.input.startsWith(TITLE_MARKER))!.input;
    expect(sent).not.toContain("잘리는");
    expect(Array.from(/<question>\n([\s\S]*)\n<\/question>/.exec(sent)![1]!)).toHaveLength(2000);
  });

  it("a stop the runtime is slow to follow starts no title; a deactivated account's stops", async () => {
    const t = await start({
      script: (i) =>
        i.text.startsWith(TITLE_MARKER)
          ? [{ delayMs: 4000 }, { text: T }]
          : i.text === Q
            ? [{ reasoning: "생각" }, { delayMs: 80 }, { text: "늦은 답" }]
            : [{ text: "답" }],
    });
    const real = t.fake.start.bind(t.fake);
    t.fake.start = async (ctx) => {
      const s = await real(ctx);
      return ctx.ephemeral
        ? s
        : { ...s, turn: (i) => ({ events: s.turn(i).events, interrupt: async () => {} }) as never };
    };
    const c1 = t.conversation();
    const r = (await t.send(c1.id, Q)).json();
    await idle(20);
    await t.app.runs!.interrupt(r.run.id);
    await t.waitRun(r.run.id);
    await idle();
    expect(asks(t)).toBe(0);
    const c2 = t.conversation();
    await t.waitRun((await t.send(c2.id, `${Q} 그리고 표로도`)).json().run.id);
    await until(() => asks(t) === 1);
    t.app.users!.deactivate(t.f.users.owner.id);
    expect(t.fake.contexts.at(-1)!.signal!.aborted).toBe(true);
  });

  it("a server stop waits 2 seconds, no more and no less, for a title's session that does not close", async () => {
    const t = await start({ script: script(T, 4000) });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    titleSession(t, (s) => ({ close: () => held.then(() => s.close()) }));
    const c = t.conversation();
    await t.waitRun((await t.send(c.id, Q)).json().run.id);
    await until(() => asks(t) === 1);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let over = false;
      void t.app.runs!.shutdown().then(() => (over = true));
      await vi.advanceTimersByTimeAsync(1999);
      expect([t.fake.contexts.at(-1)!.signal!.aborted, over]).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(1);
      expect(over).toBe(true);
    } finally {
      vi.useRealTimers();
      release();
    }
    expect(t.app.conversations!.get(c.id)!.title).toBe(Q);
  });

  // Everything of the title's, failing one at a time. `now` is true from the turn's start until the answer's first
  // text has been handled: what is looked up then is looked up for the title.
  it.each<[string, (t: App, now: () => boolean, hit: () => never) => void]>([
    [
      "whether it is the first question",
      (t, now, hit) => {
        const store = t.app.conversations!;
        const real = store.firstUserMessageId.bind(store);
        store.firstUserMessageId = (id) => (now() ? hit() : real(id));
      },
    ],
    [
      "the conversation's name and kind",
      (t, now, hit) => {
        const store = t.app.conversations!;
        const real = store.get.bind(store);
        store.get = (id) => (now() ? hit() : real(id));
      },
    ],
    [
      "the model",
      (t, now, hit) => {
        const real = t.fake.capabilities.bind(t.fake);
        t.fake.capabilities = () => (now() ? hit() : real());
      },
    ],
    [
      "its session",
      (t, _, hit) => {
        const real = t.fake.start.bind(t.fake);
        t.fake.start = async (ctx) => (ctx.ephemeral ? hit() : real(ctx));
      },
    ],
    ["its request", (t, _, hit) => titleSession(t, () => ({ turn: () => hit() }))],
    ["its close", (t, _, hit) => titleSession(t, () => ({ close: async () => hit() }))],
    ["forgetting its session", (t, _, hit) => void (t.app.purge!.orphan = () => hit())],
    ["storing it", (t, _, hit) => void (t.app.conversations!.setAutoTitle = () => hit())],
  ])("a failure of its own never reaches the answer: %s", async (_, breaks) => {
    const t = await start({ script: script(T, 0, [{ text: "답" }, { delayMs: 40 }, { text: "변" }]) });
    let [now, hits] = [false, 0];
    const real = t.fake.start.bind(t.fake);
    t.fake.start = async (ctx) => {
      const s = await real(ctx);
      if (ctx.ephemeral) return s;
      const turn: typeof s.turn = (input) => {
        const of = s.turn(input);
        now = true;
        const events = (async function* () {
          for await (const ev of of.events) {
            yield ev;
            await idle(0);
            now = false;
          }
        })();
        return { events, interrupt: () => of.interrupt() };
      };
      return { ...s, turn };
    };
    breaks(
      t,
      () => now,
      () => {
        hits++;
        throw new Error("synthetic");
      },
    );
    const c = t.conversation();
    const r = (await t.send(c.id, Q)).json();
    // Read from the store: a request would look the conversation up too.
    await until(() => !!t.app.runs!.get(r.run.id)?.endedAt);
    const run = t.app.runs!.get(r.run.id)!;
    await until(() => hits > 0);
    await idle();
    expect([run.status, run.errorCode]).toEqual(["done", null]);
    expect(await t.app.runs!.quiet(c.id, 500)).toBe(true);
    const reply = t.app.conversations!.messages(c.id, { limit: 10 }).at(-1)!;
    expect(reply.parts).toEqual([{ type: "text", text: "답변" }]);
  });

  it("a stop after the answer began keeps the title coming", async () => {
    const t = await start({ script: script(T, 60, [{ text: "답" }, { delayMs: 5000 }]) });
    const c = t.conversation();
    const r = (await t.send(c.id, Q)).json();
    await until(() => t.fake.turnLog.some((x) => x.input.startsWith(TITLE_MARKER)));
    await t.app.runs!.interrupt(r.run.id);
    expect((await t.waitRun(r.run.id)).status).toBe("interrupted");
    await until(() => t.app.conversations!.get(c.id)!.title === T);
  });

  it("a value registered while it is written is masked", async () => {
    const t = await start({ script: script("비밀토마토12345 조회", 60) });
    const c = t.conversation();
    await t.waitRun((await t.send(c.id, Q)).json().run.id);
    knownSecrets.add("비밀토마토12345");
    await until(() => t.app.conversations!.get(c.id)!.title !== Q);
    expect(t.app.conversations!.get(c.id)!.title).toBe("[숨김] 조회");
  });

  it("stops by itself after 30 seconds", async () => {
    const timer = vi.spyOn(realClock, "timer");
    try {
      const t = await start({ script: script(T, 4000) });
      const c = t.conversation();
      await t.waitRun((await t.send(c.id, Q)).json().run.id);
      await until(() => asks(t) === 1);
      const signal = t.fake.contexts.at(-1)!.signal!;
      const limits = timer.mock.calls.filter(([ms]) => ms === 30_000);
      expect([limits.length, signal.aborted]).toEqual([1, false]);
      limits[0]![1](); // its time is up
      expect(signal.aborted).toBe(true);
      expect(await t.app.runs!.quiet(c.id)).toBe(true);
      expect([t.app.conversations!.get(c.id)!.title, t.fake.closed]).toEqual([Q, t.fake.opened]);
    } finally {
      timer.mockRestore();
    }
  });

  it("a delete stops it, and the conversation is quiet only once its session is closed", async () => {
    const t = await start({ script: script(T, 4000) });
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    titleSession(t, (s) => ({ close: () => held.then(() => s.close()) }));
    const c = t.conversation();
    await t.waitRun((await t.send(c.id, Q)).json().run.id);
    await until(() => asks(t) === 1);
    t.app.conversations!.delete(c.id);
    expect(t.fake.contexts.at(-1)!.signal!.aborted).toBe(true);
    expect(await t.app.runs!.quiet(c.id, 100)).toBe(false);
    release();
    expect(await t.app.runs!.quiet(c.id, 2000)).toBe(true);
    expect(t.fake.closed).toBe(t.fake.opened);
  });
});

describe("cleanTitle (#557)", () => {
  it.each([
    // each step, once
    ["#삼성전자 비교", "삼성전자 비교"],
    ["## 삼성전자 비교", "삼성전자 비교"],
    ["제목: 삼성전자 비교", "삼성전자 비교"],
    ["대화 제목： 삼성전자 비교", "삼성전자 비교"],
    ["Title: Samsung vs AAPL", "Samsung vs AAPL"],
    ["**삼성전자 비교**", "삼성전자 비교"],
    ...['""', "''", "``", "“”", "‘’", "「」", "『』", "《》", "<>"].map((p) => [
      `${p[0]}삼성전자 비교${p[1]}`,
      "삼성전자 비교",
    ]),
    ["삼성전자 비교.", "삼성전자 비교"],
    ["삼성전자 비교。", "삼성전자 비교"],
    // in this order, with blanks between
    ['# 제목: ** "삼성전자 비교." **', "삼성전자 비교"],
    ["제목: **삼성전자 비교**", "삼성전자 비교"],
    ['"삼성전자 비교."', "삼성전자 비교"],
    // not dressing
    ["《책》 줄거리", "《책》 줄거리"],
    ["C# 문법", "C# 문법"],
    ["영화 제목: 뜻과 유래", "영화 제목: 뜻과 유래"],
    // around it
    ["\n  삼성전자\t비교 \r\n\n", "삼성전자 비교"],
    ["\ufeff삼성\u200b전자\u0007 비교", "삼성전자 비교"],
    ["가".repeat(40), "가".repeat(40)],
    [`"${"가".repeat(40)}."`, "가".repeat(40)],
    // blanks inside are put together last, for the title that is shown: the line was counted as it came
    [`계획${" ".repeat(196)}정리`, "계획 정리"],
    [`${"가".repeat(20)}  ${"가".repeat(19)}`, `${"가".repeat(20)} ${"가".repeat(19)}`],
  ])("%j → %j", (raw, title) => expect(cleanTitle(raw)).toBe(title));

  it.each([
    // dressing in another order, or twice, is left and so refused
    "**제목: 비교**",
    "**# 비교**",
    "제목: # 비교",
    "# # 비교",
    "제목: 제목: 비교",
    '"비교".',
    '"A"와 "B"',
    "《A》와 《B》",
    "「『비교』」",
    "**비교**.",
    "비교..",
    "비교 **표**",
    "비교 __표__",
    "`표` 비교",
    // no title at all
    "",
    "\n",
    "**",
    '""',
    "?!",
    "한 줄\n두 줄",
    "가".repeat(41),
    // too long a line, whatever would come off it
    `${"#".repeat(200)}비교`,
    `계획${" ".repeat(197)}정리`,
    `계획 정리${" ".repeat(196)}`,
    // the first step looks at the line as it came
    " # 비교",
    DEFAULT_TITLE,
    `"${DEFAULT_TITLE}"`,
    DEFAULT_TITLE.replace(" ", "  "),
    "죄송하지만 어려움",
    "미안, 그건 어려움",
    "Sorry, no title",
    "I can't do that",
    "I can’t do that",
    "SorryAboutThat",
    "I can'tHelp",
    "표로 정리했습니다",
    "내용을 알려 주세요",
    "비교할 수 있어요",
    "둘 다 좋아요",
    "표로 정리해요",
  ])("%j is not used", (raw) => expect(cleanTitle(raw)).toBeUndefined());

  it.each([
    ["가".repeat(15), false],
    ["가".repeat(16), true],
    // The ends do not count, what is between does, as it was written.
    [` \n${"가".repeat(15)}\n `, false],
    [` \n${"가".repeat(16)}\n `, true],
    ["1234567 1234567", false],
    ["1234567  1234567", true],
    ["1234567\n\n1234567", true],
    ["😀".repeat(15), false],
    ["😀".repeat(16), true],
  ])("a question of 15 characters or fewer is its own title: %j → %s", (question, wants) =>
    expect(wantsTitle(question)).toBe(wants),
  );
});
