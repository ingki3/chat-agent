import { describe, expect, it } from "vitest";
import { Message, StartRunResponse, sendTagOfKey, type Run } from "@agentlee/shared";
import { runs as runsTable } from "../src/db/schema.js";
import { RESEARCH_FAILURE_TEXT } from "../src/research/engine.js";
import {
  ExitUnconfirmedError,
  RuntimeFailure,
  RuntimeRegistry,
  SessionGoneError,
  type RuntimeAdapter,
  type RuntimeEvent,
  type RuntimeSession,
} from "../src/runtime/adapter.js";
import { FakeRuntime, releaseGate } from "../src/runtime/fake.js";
import { EVENT_RETENTION_MS, RunManager, idempotencyHash, sendTagOfHash } from "../src/runtime/runs.js";
import { reasonText } from "../src/schedules/handler.js";
import { clock, events, openEvents, start, textOf } from "./helpers/runs-app.js";
import { runtimeContract } from "./helpers/runtime-contract.js";

runtimeContract("FakeRuntime", () => new FakeRuntime(), {
  short: "안녕 반가워",
  long: "/long 100",
  remember: "내 이름은 토마토야",
  recall: "기억나?",
  recallCheck: (answer) => /2번째/.test(answer),
});

describe("runs: send and stream", () => {
  it("streams a reply, saves it, and keeps reasoning out of the stream and the API", async () => {
    const { mom, conversation, send, stream, waitRun } = await start();
    const c = conversation();
    const r = await send(c.id, "사과 바나나");
    expect(r.statusCode).toBe(201);
    const body = StartRunResponse.parse(r.json());
    expect(body.message?.parts).toEqual([{ type: "text", text: "사과 바나나" }]);
    expect(body.assistant).toMatchObject({ role: "assistant", runtime: "claude-code", model: "fake-large" });

    const s = await stream(body.run.id);
    expect(s.status).toBe(200);
    const { frames, ended } = await s.read();
    expect(ended).toBe(true);
    const evs = events(frames);
    expect(evs.at(-1)).toEqual({ type: "done", messageId: body.assistant.id, status: "complete" });
    expect(textOf(frames)).toMatch(/사과 바나나/);
    expect(evs.some((e) => e.type === "usage")).toBe(true);
    // Ids are 1..n without gaps.
    expect(frames.filter((f) => f.data).map((f) => f.id)).toEqual(evs.map((_, i) => i + 1));
    expect(JSON.stringify(frames)).not.toMatch(/되풀이한다/);

    expect((await waitRun(body.run.id)).status).toBe("done");
    const list = (await mom.get(`/api/conversations/${c.id}/messages`)).json().items as Message[];
    const reply = list.at(-1)!;
    expect(reply).toMatchObject({ status: "complete", role: "assistant" });
    expect(reply.parts).toEqual([{ type: "text", text: textOf(frames) }]);
    expect(JSON.stringify(list)).not.toMatch(/되풀이한다/);
  });

  it("same Idempotency-Key twice → one run, one user message; reused on another conversation → 409", async () => {
    const { app, conversation, send, waitRun } = await start();
    const c = conversation();
    const k = { "idempotency-key": "key-12345678" };
    const [a, b] = await Promise.all([send(c.id, "한 번만", k), send(c.id, "한 번만", k)]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json().run.id).toBe(b.json().run.id);
    await waitRun(a.json().run.id);
    const again = await send(c.id, "한 번만", k);
    expect(again.statusCode).toBe(200);
    expect(again.json().run.id).toBe(a.json().run.id);
    const users = app.conversations!.messages(c.id, { limit: 100 }).filter((m) => m.role === "user");
    expect(users).toHaveLength(1);
    expect((await send(conversation().id, "x", k)).statusCode).toBe(409);
    expect((await send(c.id, "x", { "idempotency-key": "bad key!" })).statusCode).toBe(400);
  });

  it("#308: the owner's list tags a keyed send's user message (derived, never the key); no tag otherwise", async () => {
    const { f, as, mom, conversation, send, waitRun } = await start();
    const c = conversation();
    const key = "k-308-send-tag-key";
    const sent = await send(c.id, "꼬리표", { "idempotency-key": key });
    expect(sent.statusCode).toBe(201);
    await waitRun(sent.json().run.id);
    const untagged = await send(c.id, "키 없이");
    await waitRun(untagged.json().run.id);
    const res = await mom.get(`/api/conversations/${c.id}/messages`);
    const items = res.json().items as Message[];
    const tag = await sendTagOfKey(key);
    expect(tag).toMatch(/^[0-9a-f]{32}$/);
    expect(sendTagOfHash(idempotencyHash(key))).toBe(tag);
    expect(items.map((m) => [m.role, m.sendTag ?? null])).toEqual([
      ["user", tag],
      ["assistant", null],
      ["user", null],
      ["assistant", null],
    ]);
    // Neither the key nor what the server stores of it is in the list.
    expect(res.body).not.toContain(key);
    expect(res.body).not.toContain(idempotencyHash(key).slice("sha256:".length));
    // A shared reader's projection never carries it.
    const share = await mom.post(`/api/conversations/${c.id}/shares`, {
      target: { audience: "family" },
      mode: "live",
    });
    expect(share.statusCode).toBeLessThan(300);
    const shared = await as(f.cookies.shared).get(`/api/conversations/${c.id}/messages`);
    expect(shared.statusCode).toBe(200);
    expect(shared.json().items.length).toBeGreaterThan(0);
    expect(shared.body).not.toContain("sendTag");
    // Edited (another tab, its own key): the new version names the send it replaced — not to the shared reader.
    const first = items[0]!;
    const edited = await mom.post(
      `/api/conversations/${c.id}/messages/${first.id}/edit`,
      { lastSeq: 9999, text: "고친 꼬리표" },
      { "idempotency-key": "k-308-edit-key" },
    );
    expect(edited.statusCode).toBe(200);
    await waitRun(edited.json().run.id);
    const after = (await mom.get(`/api/conversations/${c.id}/messages`)).json().items as Message[];
    const mine = after.find((m) => m.id === edited.json().message.id)!;
    expect(mine.sendTag).toBe(await sendTagOfKey("k-308-edit-key"));
    expect(mine.replacedSendTags).toEqual([tag]);
    expect((await as(f.cookies.shared).get(`/api/conversations/${c.id}/messages`)).body).not.toContain(
      "replacedSendTags",
    );
  });

  it("#308: a write decided for another account is refused (409 account_mismatch), nothing written, its key unspent", async () => {
    const { app, f, mom, conversation, send, waitRun } = await start();
    const c = conversation();
    const other = { "x-agentlee-account": f.users.shared.id };
    const k = { "idempotency-key": "k-308-account-key" };
    const refused = await send(c.id, "다른 계정의 글", { ...other, ...k });
    expect([refused.statusCode, refused.json().error]).toEqual([409, "account_mismatch"]);
    expect(app.conversations!.messages(c.id, { limit: 100 })).toHaveLength(0);
    // Conversation create and settings: refused the same way, nothing changed.
    const before = app.conversations!.list(f.users.owner.id, { limit: 100 }).items.length;
    const created = await mom.post("/api/conversations", {}, other);
    expect([created.statusCode, created.json().error]).toEqual([409, "account_mismatch"]);
    expect(app.conversations!.list(f.users.owner.id, { limit: 100 }).items.length).toBe(before);
    const put = await app.inject({
      method: "PUT",
      url: `/api/conversations/${c.id}/settings`,
      headers: {
        host: "localhost:3000",
        cookie: f.cookies.owner,
        origin: "http://localhost:3000",
        "x-agent-lee": "1",
        "content-type": "application/json",
        ...other,
      },
      payload: { model: "x" },
    });
    expect([put.statusCode, put.json().error]).toEqual([409, "account_mismatch"]);
    // The same key, for the right account: written once.
    const mine = { "x-agentlee-account": f.users.owner.id, ...k };
    const ok = await send(c.id, "내 글", mine);
    expect(ok.statusCode).toBe(201);
    await waitRun(ok.json().run.id);
    expect((await send(c.id, "내 글", mine)).statusCode).toBe(200);
    expect(app.conversations!.messages(c.id, { limit: 100 }).filter((m) => m.role === "user")).toHaveLength(
      1,
    );
  });

  it("#308: a send refused for a run in progress keeps nothing of its key — the same key goes through later", async () => {
    const { conversation, send, waitRun } = await start({ script: () => [{ delayMs: 200 }, { text: "끝" }] });
    const c = conversation();
    const first = await send(c.id, "하나");
    const k = { "idempotency-key": "k-308-refused-then-ok" };
    const refused = await send(c.id, "둘", k);
    expect([refused.statusCode, refused.json().error]).toEqual([409, "run_in_progress"]);
    await waitRun(first.json().run.id);
    const again = await send(c.id, "둘", k);
    expect(again.statusCode).toBe(201);
    expect(again.json().message.parts).toEqual([{ type: "text", text: "둘" }]);
  });

  it("allows one run per conversation at a time", async () => {
    const { conversation, send, waitRun } = await start({ script: () => [{ delayMs: 200 }, { text: "끝" }] });
    const c = conversation();
    const first = await send(c.id, "하나");
    const second = await send(c.id, "둘");
    expect(second.statusCode).toBe(409);
    expect(second.json()).toEqual({ error: "run_in_progress" });
    // Another conversation is not blocked.
    expect((await send(conversation().id, "다른 대화")).statusCode).toBe(201);
    await waitRun(first.json().run.id);
    expect((await send(c.id, "셋")).statusCode).toBe(201);
  });

  it("fails cleanly without a runtime, and without leaking runtime error text", async () => {
    const none = await start({ noRuntime: true });
    const r = await none.send(none.conversation().id, "x");
    expect(r.json().run).toMatchObject({ status: "failed", errorCode: "no_runtime" });

    const broken = await start({ script: () => [{ text: "잠시" }, { fail: "SECRET internal stack" }] });
    const run = (await broken.send(broken.conversation().id, "x")).json().run as Run;
    const { frames } = await (await broken.stream(run.id)).read();
    expect(events(frames).find((e) => e.type === "error")).toMatchObject({ code: "runtime_error" });
    expect(JSON.stringify(frames)).not.toMatch(/SECRET/);
    expect((await broken.waitRun(run.id)).status).toBe("failed");
  });

  it("turns a usage-limit signal into a notice and a failed run", async () => {
    const { conversation, send, stream } = await start({ script: () => [{ limit: "한도 도달" }] });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const evs = events((await (await stream(run.id)).read()).frames);
    expect(evs.map((e) => e.type)).toEqual(["notice", "error", "done"]);
    expect(evs[1]).toMatchObject({ code: "usage_limit" });
  });
});

describe("runs: reconnect, keep-alive, interrupt", () => {
  it("reconnecting with Last-Event-ID replays the rest without duplicates or gaps", async () => {
    const { conversation, send, stream, waitRun, base, f } = await start({
      script: () => Array.from({ length: 30 }, (_, i) => [{ text: `${i} ` }, { delayMs: 5 }]).flat(),
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const first = await stream(run.id);
    await first.read((f) => f.filter((x) => x.data).length >= 7);
    await first.cancel();
    const lastId = first.frames.filter((x) => x.data).at(-1)!.id!;
    const second = await stream(run.id, { lastEventId: lastId });
    const rest = (await second.read()).frames.filter((x) => x.data);
    await waitRun(run.id);
    const full = (await (await stream(run.id)).read()).frames.filter((x) => x.data);
    const stitched = [...first.frames.filter((x) => x.data && x.id! <= lastId), ...rest];
    expect(stitched.map((x) => x.id)).toEqual(full.map((x) => x.id));
    expect(stitched.map((x) => x.data)).toEqual(full.map((x) => x.data));
    // ?lastEventId= works too (EventSource cannot set headers on the first connect).
    const viaQuery = await openEvents(`${base}/api/runs/${run.id}/events?lastEventId=${lastId}`, {
      cookie: f.cookies.owner,
    });
    expect((await viaQuery.read()).frames.filter((x) => x.data).map((x) => x.id)).toEqual(
      rest.map((x) => x.id),
    );
  });

  it("keeps the connection alive through a long silent tool call", async () => {
    const { conversation, send, stream } = await start({
      heartbeatMs: 100,
      script: () => [{ text: "시작 " }, { tool: "slow", ms: 1500 }, { text: "끝" }],
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const { frames, ended } = await (await stream(run.id)).read();
    expect(ended).toBe(true);
    const toolStart = frames.findIndex((f) => f.data?.type === "tool_start");
    const toolEnd = frames.findIndex((f) => f.data?.type === "tool_end");
    // Keep-alive comments flowed while the tool was silent.
    expect(frames.slice(toolStart, toolEnd).filter((f) => f.comment === "hb").length).toBeGreaterThanOrEqual(
      10,
    );
    expect(events(frames).at(-1)).toMatchObject({ type: "done", status: "complete" });
  });

  it("interrupt stops the reply and keeps the partial text as stopped", async () => {
    const { mom, conversation, send, stream, waitRun } = await start({
      script: () => Array.from({ length: 200 }, (_, i) => [{ text: `w${i} ` }, { delayMs: 10 }]).flat(),
    });
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    const s = await stream(run.id);
    await s.read((f) => f.filter((x) => x.data?.type === "delta").length >= 5);
    const r = await mom.post(`/api/runs/${run.id}/interrupt`);
    expect(r.statusCode).toBe(200);
    const end = await waitRun(run.id);
    expect(end.status).toBe("interrupted");
    const { frames } = await s.read();
    expect(events(frames).at(-1)).toMatchObject({ type: "done", status: "stopped" });
    const reply = app_last(await mom.get(`/api/conversations/${c.id}/messages`));
    expect(reply.status).toBe("stopped");
    const saved = (reply.parts[0] as { text: string }).text;
    expect(saved.length).toBeGreaterThan(0);
    expect(saved.split(" ").length).toBeLessThan(200);
    // Interrupting again is harmless.
    expect((await mom.post(`/api/runs/${run.id}/interrupt`)).json().status).toBe("interrupted");
  });

  it("keeps running when the browser goes away; reopening shows the whole reply", async () => {
    const { conversation, send, stream, waitRun } = await start({
      script: () => Array.from({ length: 20 }, (_, i) => [{ text: `${i} ` }, { delayMs: 10 }]).flat(),
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const s = await stream(run.id);
    await s.read((f) => f.filter((x) => x.data).length >= 2);
    await s.cancel();
    expect((await waitRun(run.id)).status).toBe("done");
    const again = await (await stream(run.id)).read();
    expect(textOf(again.frames).trim().split(" ")).toHaveLength(20);
  });
});

describe("runs: sessions, permissions, restart, retention", () => {
  it("resumes the runtime session for the next message; an edit starts a new one", async () => {
    const { app, conversation, send, waitRun, mom } = await start();
    const c = conversation();
    const r1 = (await send(c.id, "첫째")).json() as { run: Run; message: Message };
    await waitRun(r1.run.id);
    const r2 = (await send(c.id, "둘째")).json() as { run: Run; assistant: Message };
    await waitRun(r2.run.id);
    const second = app.conversations!.messageById(r2.assistant.id)!;
    expect(JSON.stringify(second.parts)).toMatch(/2번째/);
    expect(app.conversations!.sessions(c.id)).toHaveLength(1);

    const edit = await mom.post(`/api/conversations/${c.id}/messages/${r1.message.id}/edit`, {
      lastSeq: 9999,
      text: "고친 첫째",
    });
    expect(edit.statusCode).toBe(200);
    await waitRun(edit.json().run.id);
    const sessions = app.conversations!.sessions(c.id);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.conversationRevision).toBe(1);
    const reply = app.conversations!.messageById(edit.json().assistant.id)!;
    expect(JSON.stringify(reply.parts)).not.toMatch(/번째/);
  });

  it("falls back to a fresh session when the runtime lost the old one", async () => {
    const { app, fake, conversation, send, waitRun } = await start();
    const c = conversation();
    await waitRun((await send(c.id, "첫째")).json().run.id);
    const old = app.conversations!.sessions(c.id)[0]!;
    fake.forget(old.externalSessionId);
    const r = (await send(c.id, "둘째")).json();
    expect((await waitRun(r.run.id)).status).toBe("done");
    const now = app.conversations!.sessions(c.id);
    expect(now.map((s) => s.externalSessionId)).not.toContain(old.externalSessionId);
  });

  it("regenerate streams a new reply in place of the old one", async () => {
    const { mom, conversation, send, waitRun, stream } = await start();
    const c = conversation();
    const first = (await send(c.id, "질문")).json();
    await waitRun(first.run.id);
    const r = await mom.post(`/api/conversations/${c.id}/messages/${first.assistant.id}/regenerate`);
    expect(r.statusCode).toBe(200);
    const body = StartRunResponse.parse(r.json());
    expect(body.assistant.replaces).toBe(first.assistant.id);
    const { frames } = await (await stream(body.run.id)).read();
    expect(events(frames).at(-1)).toMatchObject({
      type: "done",
      messageId: body.assistant.id,
      status: "complete",
    });
  });

  describe("#600: a message sent and an earlier answer made again, in either order", () => {
    /** A conversation with one answer; every later answer waits at `gate` until it is let go. */
    async function held(gate: string) {
      const t = await start();
      const c = t.conversation();
      releaseGate(gate);
      const first = (await t.send(c.id, `/gate ${gate}`)).json<StartRunResponse>();
      await t.waitRun(first.run.id);
      const again = (id: string, k: Record<string, string> = {}) =>
        t.mom.post(`/api/conversations/${c.id}/messages/${id}/regenerate`, {}, k);
      const now = () => [
        t.app.conversations!.get(c.id)!.revision,
        t.app.conversations!.messages(c.id, { limit: 50 }),
      ];
      const runs = () => t.db.select().from(runsTable).all().length;
      /** The answer being written has come to its gate: nothing changes until it is let go. */
      const waiting = async (id: string) => {
        for (
          let i = 0;
          !JSON.stringify(t.app.conversations!.messageById(id)!.parts).includes("기다릴게요");
          i++
        ) {
          if (i > 400) throw new Error("the answer did not come to its gate");
          await new Promise((r) => setTimeout(r, 10));
        }
      };
      const end = async (id: string) => {
        releaseGate(gate);
        expect((await t.waitRun(id)).status).toBe("done");
      };
      return { ...t, c, first, again, now, runs, waiting, end };
    }
    const says = (r: { statusCode: number; json: () => unknown }) => [
      r.statusCode,
      (r.json() as { error?: string }).error,
    ];

    it("the message first: refused while it is answered and once it is; the refused key is free", async () => {
      const t = await held("g600-send");
      const second = (await t.send(t.c.id, "/gate g600-send")).json<StartRunResponse>();
      const k = { "idempotency-key": "k-600-refused" };
      await t.waiting(second.assistant.id);
      const during = t.now();
      expect(says(await t.again(t.first.assistant.id, k))).toEqual([409, "run_in_progress"]);
      expect([t.now(), t.runs()]).toEqual([during, 2]);
      await t.end(second.run.id);
      const after = t.now();
      expect(says(await t.again(t.first.assistant.id, k))).toEqual([409, "later_message"]);
      expect([t.now(), t.runs()]).toEqual([after, 2]);
      // The same key for the answer that is the last word: a run of its own.
      const last = await t.again(second.assistant.id, k);
      expect([last.statusCode, last.json().assistant.replaces]).toEqual([200, second.assistant.id]);
      await t.end(last.json().run.id);
      expect(t.runs()).toBe(3);
    });

    it("the answer first: the message is refused meanwhile, taken later; the answer's key still brings its run", async () => {
      const t = await held("g600-again");
      const k = { "idempotency-key": "k-600-taken" };
      const made = (await t.again(t.first.assistant.id, k)).json<StartRunResponse>();
      await t.waiting(made.assistant.id);
      const during = t.now();
      expect(says(await t.send(t.c.id, "/gate g600-again"))).toEqual([409, "run_in_progress"]);
      expect(t.now()).toEqual(during);
      await t.end(made.run.id);
      const second = await t.send(t.c.id, "/gate g600-again");
      expect(second.statusCode).toBe(201);
      const sent = second.json<StartRunResponse>();
      await t.end(sent.run.id);
      const after = t.now();
      const replay = await t.again(t.first.assistant.id, k);
      expect([replay.statusCode, replay.json().run.id]).toEqual([200, made.run.id]);
      expect(says(await t.again(made.assistant.id))).toEqual([409, "later_message"]);
      expect(says(await t.again(t.first.assistant.id))).toEqual([404, "not_found"]);
      expect(says(await t.again(sent.message!.id))).toEqual([404, "not_found"]);
      expect([t.now(), t.runs()]).toEqual([after, 3]);
    });
  });

  describe("#606: an edit says which message the screen shows last", () => {
    async function asked() {
      const t = await start();
      const c = t.conversation();
      const ask = async (text: string) => {
        const r = (await t.send(c.id, text)).json<StartRunResponse>();
        await t.waitRun(r.run.id);
        return r;
      };
      /** The number a screen that has read the list now sends. */
      const seen = async () =>
        ((await t.mom.get(`/api/conversations/${c.id}/messages?limit=100`)).json().items as Message[]).at(-1)!
          .seq;
      const edit = async (id: string, lastSeq?: unknown, k: Record<string, string> = {}) => {
        const url = `/api/conversations/${c.id}/messages/${id}/edit`;
        const r = await t.mom.post(url, { text: "고친 글", lastSeq }, k);
        const body = r.json<StartRunResponse & { error?: string }>();
        if (r.statusCode === 200) await t.waitRun(body.run.id);
        return { is: [r.statusCode, body.error ?? body.run.id], body };
      };
      const rows = () =>
        ["conversations", "messages", "runs", "run_events", "runtime_sessions"].map((n) =>
          t.db.$client.prepare(`select * from ${n}`).all(),
        );
      return { ...t, c, ask, seen, edit, rows };
    }

    it("refused, its key is free; taken, the key brings its run whatever the number; none: an old screen", async () => {
      const t = await asked();
      const q1 = (await t.ask("하나")).message!.id;
      const old = await t.seen();
      await t.ask("다른 창에서 보낸 말");
      const before = t.rows();
      const k = { "idempotency-key": "k-606-refused" };
      for (let i = 0; i < 2; i++) expect((await t.edit(q1, old, k)).is).toEqual([409, "unseen_message"]);
      expect(t.rows()).toEqual(before);
      const made = await t.edit(q1, await t.seen(), k);
      expect(made.body.message).toMatchObject({ replaces: q1 });
      await t.ask("그 뒤");
      const after = t.rows();
      // A page opened before #606 sends no number: refused twice, nothing changed.
      const k2 = { "idempotency-key": "k-606-old-screen" };
      const q2 = made.body.message!.id;
      for (let i = 0; i < 2; i++) expect((await t.edit(q2, undefined, k2)).is).toEqual([409, "stale_build"]);
      // The request taken before, once more: its run, though something was said since — with no number too.
      for (const n of [old, undefined]) expect((await t.edit(q1, n, k)).is).toEqual([200, made.body.run.id]);
      expect(t.rows()).toEqual(after);
      expect((await t.edit(q2, await t.seen(), k2)).body.message).toMatchObject({ replaces: q2 });
    });

    it("while an answer is written: `run_in_progress` first; then the list read at its start is enough", async () => {
      const t = await asked();
      const q1 = (await t.ask("하나")).message!.id;
      const old = await t.seen();
      const going = (await t.send(t.c.id, "/gate g606")).json<StartRunResponse>();
      const now = await t.seen();
      expect(now).toBe(going.assistant.seq);
      for (const n of [now, old, undefined])
        expect((await t.edit(q1, n)).is).toEqual([409, "run_in_progress"]);
      releaseGate("g606");
      await t.waitRun(going.run.id);
      expect((await t.edit(q1, old)).is).toEqual([409, "unseen_message"]);
      expect((await t.edit(q1, now)).body.message).toMatchObject({ replaces: q1 });
    });

    it("changed or made again in another window: the old message is not there, one before it is refused", async () => {
      const t = await asked();
      const q1 = (await t.ask("하나")).message!.id;
      const q2 = (await t.ask("둘")).message!.id;
      const old = await t.seen();
      const { message, assistant } = (await t.edit(q2, old)).body;
      expect((await t.edit(q2, old)).is).toEqual([404, "not_found"]);
      expect((await t.edit(q2)).is).toEqual([409, "stale_build"]);
      expect((await t.edit(q1, old)).is).toEqual([409, "unseen_message"]);
      // (The changed question shown, its new answer not.)
      expect((await t.edit(message!.id, message!.seq)).is).toEqual([409, "unseen_message"]);
      const known = await t.seen();
      const url = `/api/conversations/${t.c.id}/messages/${assistant.id}/regenerate`;
      await t.waitRun((await t.mom.post(url)).json<StartRunResponse>().run.id);
      expect((await t.edit(q1, known)).is).toEqual([409, "unseen_message"]);
      expect((await t.edit(q1, await t.seen())).body.message).toMatchObject({ replaces: q1 });
    });

    it("not a whole number from 0 on: 400", async () => {
      const t = await asked();
      const q1 = (await t.ask("하나")).message!.id;
      for (const bad of ["2", -1, 1.5, null])
        expect((await t.edit(q1, bad)).is).toEqual([400, "invalid_request"]);
    });
  });

  it("other users cannot read or stop a run", async () => {
    const { f, as, conversation, send, stream } = await start({
      script: () => [{ delayMs: 300 }, { text: "x" }],
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const son = as(f.cookies.shared);
    expect((await son.get(`/api/runs/${run.id}`)).statusCode).toBe(403);
    expect((await son.post(`/api/runs/${run.id}/interrupt`)).statusCode).toBe(403);
    expect((await stream(run.id, { cookie: f.cookies.shared })).status).toBe(403);
    expect((await as(f.cookies.admin).get(`/api/runs/${run.id}`)).statusCode).toBe(403);
  });

  it("deactivating the user closes their open stream and stops their run", async () => {
    const { app, f, conversation, send, stream, waitRun } = await start({
      script: () => Array.from({ length: 300 }, (_, i) => [{ text: `${i} ` }, { delayMs: 10 }]).flat(),
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const s = await stream(run.id);
    await s.read((fr) => fr.filter((x) => x.data).length >= 3);
    app.users!.deactivate(f.users.owner.id);
    const { ended } = await s.read();
    expect(ended).toBe(true);
    const row = app.runs!.get(run.id)!;
    for (let i = 0; i < 100 && !row.endedAt; i++) await new Promise((r) => setTimeout(r, 10));
    expect(app.runs!.get(run.id)!.status).toBe("interrupted");
    void waitRun;
  });

  it("closes the stream when the session is revoked, while the run itself goes on", async () => {
    const { app, f, conversation, send, stream } = await start({
      script: () => Array.from({ length: 300 }, (_, i) => [{ text: `${i} ` }, { delayMs: 10 }]).flat(),
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const s = await stream(run.id);
    await s.read((fr) => fr.filter((x) => x.data).length >= 3);
    // A password change elsewhere ends every session of the user.
    app.users!.setPassword(f.users.owner.id, f.users.owner.passwordHash!);
    const { ended, frames } = await s.read();
    expect(ended).toBe(true);
    expect(events(frames).some((e) => e.type === "done")).toBe(false);
    expect(app.runs!.get(run.id)!.status).toBe("running");
    await app.runs!.interrupt(run.id);
  });

  it("after a restart, runs that were running are failed with a notice", async () => {
    const { app, db, conversation, send, stream } = await start({ script: () => [{ delayMs: 5000 }] });
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    // Simulate the process dying mid-run: a new manager over the same database recovers.
    const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
    db.update(runsTable).set({ status: "running" }).run();
    expect(manager.recover()).toBeGreaterThanOrEqual(1);
    const row = manager.get(run.id)!;
    expect(row).toMatchObject({ status: "failed", errorCode: "server_restart" });
    expect(app.conversations!.messageById(row.assistantMessageId)!.status).toBe("error");
    const evs = manager.eventsAfter(run.id, 0).map((e) => e.data);
    expect(evs.slice(-2)).toEqual([
      { type: "error", code: "server_restart", message: expect.stringMatching(/서버 재시작/) },
      { type: "done", messageId: row.assistantMessageId, status: "error" },
    ]);
    void stream;
  });

  it("keeps events for an hour after the run ends, then answers 410", async () => {
    const { app, db, conversation, send, waitRun, mom } = await start();
    const run = (await send(conversation().id, "x")).json().run as Run;
    await waitRun(run.id);
    expect(app.runs!.purgeEvents()).toBe(0);
    db.update(runsTable)
      .set({ endedAt: Date.now() - EVENT_RETENTION_MS - 1000 })
      .run();
    expect(app.runs!.purgeEvents()).toBeGreaterThan(0);
    expect((await mom.get(`/api/runs/${run.id}/events`)).statusCode).toBe(410);
    void clock;
  });
});

function app_last(res: { json: () => { items: Message[] } }): Message {
  return res.json().items.at(-1)!;
}

/** A runtime that hangs: its turn never ends and interrupt() does nothing (or its session never opens). */
function stuckRuntime(mode: "turn" | "start"): RuntimeAdapter {
  const session: RuntimeSession = {
    externalSessionId: "stuck",
    setModel: async () => {},
    close: async () => {},
    turn: () => ({
      events: (async function* (): AsyncGenerator<RuntimeEvent> {
        yield { type: "text_delta", text: "부분 " };
        yield { type: "text_delta", text: "응답" };
        await new Promise(() => {}); // never ends
      })(),
      interrupt: async () => {
        throw new Error("cannot interrupt");
      },
    }),
  };
  return {
    id: "claude-code",
    capabilities: () => ({
      models: [{ id: "stuck", label: "Stuck", efforts: [] }],
      canSwitchModelInSession: false,
      canResume: false,
      usesTools: false,
    }),
    start: () => (mode === "start" ? new Promise(() => {}) : Promise.resolve(session)),
    resume: () => Promise.reject(new Error("no")),
  };
}

describe("runs: robustness (review #74)", () => {
  it("replays nothing when access was revoked between the request check and the stream", async () => {
    const { f, conversation, send, waitRun, base } = await start({
      // After the resource check, before the handler: end the session.
      beforeListen: (a) =>
        a.addHook("preHandler", async (req) => {
          if (req.headers["x-revoke"] && req.ctx.sessionToken) a.users!.deleteSession(req.ctx.sessionToken);
        }),
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    await waitRun(run.id);
    const r = await openEvents(`${base}/api/runs/${run.id}/events`, {
      cookie: f.cookies.owner,
      "x-revoke": "1",
    });
    const { frames, ended } = await r.read();
    expect(ended).toBe(true);
    expect(frames.filter((x) => x.data)).toEqual([]);
  }, 10_000);

  it("deleting the conversation during a run stops it cleanly", async () => {
    const { app, fake, conversation, send, stream } = await start({
      script: () => Array.from({ length: 200 }, (_, i) => [{ text: `${i} ` }, { delayMs: 10 }]).flat(),
    });
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    const s = await stream(run.id);
    await s.read((fr) => fr.filter((x) => x.data).length >= 3);
    const t0 = Date.now();
    app.conversations!.delete(c.id);
    expect((await s.read()).ended).toBe(true);
    // Promptly — not when the (2-second) reply would have finished on its own.
    expect(Date.now() - t0).toBeLessThan(500);
    await new Promise((r) => setTimeout(r, 100)); // let the runtime notice; nothing may throw meanwhile
    expect(app.runs!.liveCount()).toBe(0);
    expect(app.runs!.get(run.id)).toBeUndefined();
    expect(fake.closed).toBe(fake.opened);
  });

  it("a runtime that ignores interrupt is not waited for: the run ends after the grace period", async () => {
    const { app, mom, conversation, send, waitRun } = await start({
      adapter: stuckRuntime("turn"),
      graceMs: 150,
    });
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    for (let i = 0; i < 100 && !app.conversations!.messageById(run.assistantMessageId)!.searchText; i++)
      await new Promise((r) => setTimeout(r, 10));
    await mom.post(`/api/runs/${run.id}/interrupt`);
    expect((await waitRun(run.id)).status).toBe("interrupted");
    const reply = app.conversations!.messageById(run.assistantMessageId)!;
    expect(reply.status).toBe("stopped");
    expect(JSON.stringify(reply.parts)).toMatch(/부분/);
    // The conversation is free again.
    expect((await send(c.id, "다음")).statusCode).toBe(201);
    expect(app.runs!.liveCount()).toBe(1); // only the new run
  });

  it("an interrupt while the runtime is still opening its session also ends the run", async () => {
    const { mom, conversation, send, waitRun } = await start({
      adapter: stuckRuntime("start"),
      graceMs: 100,
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    await new Promise((r) => setTimeout(r, 30));
    await mom.post(`/api/runs/${run.id}/interrupt`);
    expect((await waitRun(run.id)).status).toBe("interrupted");
  });

  it("delta part indexes match the message API even with reasoning in between", async () => {
    const { mom, conversation, send, stream, waitRun } = await start({
      script: () => [
        { reasoning: "생각" },
        { text: "첫 문단" },
        { reasoning: "더 생각" },
        { text: "둘째 문단" },
      ],
    });
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    const { frames } = await (await stream(run.id)).read();
    await waitRun(run.id);
    const reply = (await mom.get(`/api/conversations/${c.id}/messages`)).json().items.at(-1) as Message;
    for (const e of events(frames))
      if (e.type === "delta") expect((reply.parts[e.partIndex] as { text: string }).text).toContain(e.text);
    expect(reply.parts).toEqual([
      { type: "text", text: "첫 문단" },
      { type: "text", text: "둘째 문단" },
    ]);
  });

  it("keeps nothing in memory for a run that failed at once, and closes every session it opened", async () => {
    const none = await start({ noRuntime: true });
    await none.send(none.conversation().id, "x");
    expect(none.app.runs!.liveCount()).toBe(0);

    const { app, fake, conversation, send, waitRun } = await start();
    const c = conversation();
    await waitRun((await send(c.id, "하나")).json().run.id);
    await waitRun((await send(c.id, "둘")).json().run.id);
    expect(fake.opened).toBe(2);
    expect(fake.closed).toBe(2);
    expect(app.runs!.liveCount()).toBe(0);
  });

  it("revokes MCP tokens of running runs on shutdown", async () => {
    let token: string | undefined;
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: false,
        usesTools: true,
      }),
      resume: () => Promise.reject(new Error("no")),
      start: async (ctx) => {
        token = ctx.mcp?.token;
        return {
          externalSessionId: "t",
          setModel: async () => {},
          close: async () => {},
          turn: () => ({
            events: (async function* (): AsyncGenerator<RuntimeEvent> {
              yield* [] as RuntimeEvent[];
              await new Promise(() => {});
            })(),
            interrupt: async () => {},
          }),
        };
      },
    };
    const { app, conversation, send } = await start({ adapter });
    await send(conversation().id, "x");
    for (let i = 0; i < 100 && !token; i++) await new Promise((r) => setTimeout(r, 10));
    expect(app.runs!.mcpTokens.verify(token)).toBeDefined();
    await app.runs!.shutdown();
    expect(app.runs!.mcpTokens.verify(token)).toBeUndefined();
  });

  it("closes running sessions on shutdown", async () => {
    const { app, fake, conversation, send } = await start({ script: () => [{ delayMs: 5000 }] });
    await send(conversation().id, "x");
    for (let i = 0; i < 100 && fake.opened === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await app.runs!.shutdown();
    expect(fake.closed).toBe(fake.opened);
    expect(app.runs!.liveCount()).toBe(0);
  });

  it("never resumes on a runtime that cannot resume", async () => {
    const { app, conversation, send, waitRun } = await start({ canResume: false });
    const c = conversation();
    expect((await waitRun((await send(c.id, "하나")).json().run.id)).status).toBe("done");
    expect((await waitRun((await send(c.id, "둘")).json().run.id)).status).toBe("done");
    expect(app.conversations!.sessions(c.id).length).toBeGreaterThanOrEqual(1);
  });
});

/** An adapter whose start, interrupt and close the test controls. Counts closes per session. */
function controlledRuntime(o: {
  startDelayMs?: number;
  interruptHangs?: boolean;
  events?: RuntimeEvent[];
  endless?: boolean;
}) {
  const stats = { opened: 0, closes: 0 };
  const adapter: RuntimeAdapter = {
    id: "claude-code",
    capabilities: () => ({
      models: [{ id: "c", label: "C", efforts: [] }],
      canSwitchModelInSession: false,
      canResume: false,
      usesTools: false,
    }),
    resume: () => Promise.reject(new Error("no")),
    start: async () => {
      await new Promise((r) => setTimeout(r, o.startDelayMs ?? 0));
      stats.opened++;
      return {
        externalSessionId: `ctl-${stats.opened}`,
        setModel: async () => {},
        close: async () => {
          stats.closes++;
        },
        turn: () => ({
          events: (async function* () {
            for (const e of o.events ?? [{ type: "text_delta", text: "x" } as RuntimeEvent]) yield e;
            if (o.endless) await new Promise(() => {});
          })(),
          interrupt: () => (o.interruptHangs ? new Promise<void>(() => {}) : Promise.resolve()),
        }),
      };
    },
  };
  return { adapter, stats };
}

describe("runs: robustness, round 2 (review #74)", () => {
  it("a tool call without input or output is stored as null and the history still loads", async () => {
    const { adapter } = controlledRuntime({
      events: [
        { type: "tool_start", callId: "t1", name: "noop" },
        { type: "tool_end", callId: "t1" },
        { type: "text_delta", text: "끝" },
      ],
    });
    const { mom, conversation, send, waitRun } = await start({ adapter });
    const c = conversation();
    await waitRun((await send(c.id, "x")).json().run.id);
    const r = await mom.get(`/api/conversations/${c.id}/messages`);
    expect(r.statusCode).toBe(200);
    expect(r.json().items.at(-1).parts.slice(0, 2)).toEqual([
      { type: "tool_call", id: "t1", name: "noop", input: null },
      { type: "tool_result", callId: "t1", output: null },
    ]);
  });

  it("closes a session that finished opening after its conversation was deleted", async () => {
    const { adapter, stats } = controlledRuntime({ startDelayMs: 150 });
    const { app, conversation, send } = await start({ adapter });
    // The delete never saw this session (its row could not be saved): it is handed over to be forgotten (#54).
    const orphans: unknown[] = [];
    app.purge!.orphan = (ref) => void orphans.push(ref);
    const c = conversation();
    await send(c.id, "x");
    await new Promise((r) => setTimeout(r, 30));
    app.conversations!.delete(c.id);
    await new Promise((r) => setTimeout(r, 300));
    expect(stats.opened).toBe(1);
    expect(stats.closes).toBe(1);
    expect(app.runs!.liveCount()).toBe(0);
    expect(orphans).toEqual([
      expect.objectContaining({ conversationId: c.id, runtime: "claude-code", externalSessionId: "ctl-1" }),
    ]);
  });

  it("a start that fails after its session existed hands it over to be forgotten (#54 review)", async () => {
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: false,
        usesTools: false,
      }),
      resume: () => Promise.reject(new Error("no")),
      start: async (ctx) => {
        ctx.sessionStarted?.("half-open-1");
        throw new RuntimeFailure("runtime_policy");
      },
    };
    const { app, conversation, send, waitRun } = await start({ adapter });
    const handed: unknown[] = [];
    app.purge!.orphan = (ref) => void handed.push(ref);
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    expect((await waitRun(run.id)).status).toBe("failed");
    expect(handed).toEqual([
      expect.objectContaining({ conversationId: c.id, externalSessionId: "half-open-1" }),
    ]);
    // What the user reads names no single cause (#615): the same words in the chat, 깊이 조사 and a schedule.
    const words = "런타임이 허용된 범위를 벗어나 실행을 멈췄어요";
    const error = app.runs!.eventsAfter(run.id, 0).find((e) => e.data.type === "error");
    expect(error!.data).toMatchObject({ code: "runtime_policy", message: `${words}.` });
    expect(RESEARCH_FAILURE_TEXT.runtime_policy).toBe(words);
    expect(reasonText("runtime_policy", "run_failed")).toBe(words);
  });

  it("a session whose row cannot be written is handed over too, while the conversation still exists (#54 r3)", async () => {
    const { adapter, stats } = controlledRuntime({});
    const { app, db, conversation, send, waitRun } = await start({ adapter });
    const handed: unknown[] = [];
    app.purge!.orphan = (ref) => void handed.push(ref);
    db.$client.exec(
      "CREATE TRIGGER fail_sessions BEFORE INSERT ON runtime_sessions BEGIN SELECT RAISE(ABORT, 'no'); END;",
    );
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    expect((await waitRun(run.id)).status).toBe("failed");
    db.$client.exec("DROP TRIGGER fail_sessions");
    expect(app.conversations!.get(c.id)).toBeDefined();
    expect(stats.closes).toBe(1);
    expect(handed).toEqual([expect.objectContaining({ conversationId: c.id, externalSessionId: "ctl-1" })]);
  });

  it("a failed start's process counts until it has exited: quiet waits for it (#54 r3)", async () => {
    let exit!: () => void;
    const gone = new Promise<void>((r) => (exit = r));
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: false,
        usesTools: false,
      }),
      resume: () => Promise.reject(new Error("no")),
      start: async (ctx) => {
        ctx.sessionStarted?.("half-open-2", () => gone);
        throw new RuntimeFailure("runtime_policy");
      },
    };
    const { app, conversation, send, waitRun } = await start({ adapter });
    app.purge!.orphan = () => {};
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    expect((await waitRun(run.id)).status).toBe("failed");
    expect(await app.runs!.quiet(c.id, 100)).toBe(false);
    exit();
    expect(await app.runs!.quiet(c.id, 1000)).toBe(true);
  });

  it("quiet (#54 review) is true only once the session's process has really exited — not when close gave up", async () => {
    let exit!: () => void;
    const gone = new Promise<void>((r) => (exit = r));
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: false,
        usesTools: false,
      }),
      resume: () => Promise.reject(new Error("no")),
      start: async () => ({
        externalSessionId: "slow-exit",
        setModel: async () => {},
        close: async () => {
          throw new ExitUnconfirmedError();
        },
        exited: () => gone,
        turn: () => {
          let stop!: () => void;
          const stopped = new Promise<void>((r) => (stop = r));
          return {
            events: (async function* () {
              yield { type: "text_delta", text: "x" } as RuntimeEvent;
              await stopped;
            })(),
            interrupt: async () => stop(),
          };
        },
      }),
    };
    const { app, conversation, send } = await start({ adapter });
    const c = conversation();
    await send(c.id, "x");
    await new Promise((r) => setTimeout(r, 50));
    app.conversations!.delete(c.id);
    expect(await app.runs!.quiet(c.id, 100)).toBe(false);
    exit();
    expect(await app.runs!.quiet(c.id, 1000)).toBe(true);
  });

  it("a hanging interrupt blocks neither the request nor shutdown", async () => {
    const { adapter, stats } = controlledRuntime({ interruptHangs: true, endless: true });
    const { app, mom, conversation, send, waitRun } = await start({ adapter, graceMs: 100 });
    const run = (await send(conversation().id, "x")).json().run as Run;
    for (let i = 0; i < 100 && stats.opened === 0; i++) await new Promise((r) => setTimeout(r, 10));
    const t0 = Date.now();
    expect((await mom.post(`/api/runs/${run.id}/interrupt`)).statusCode).toBe(200);
    expect(Date.now() - t0).toBeLessThan(500);
    expect((await waitRun(run.id)).status).toBe("interrupted");
    // Another run that hangs, then shutdown.
    const run2 = (await send(conversation().id, "y")).json().run as Run;
    for (let i = 0; i < 100 && stats.opened < 2; i++) await new Promise((r) => setTimeout(r, 10));
    const t1 = Date.now();
    await app.runs!.shutdown();
    expect(Date.now() - t1).toBeLessThan(2500);
    expect(stats.closes).toBe(2);
    void run2;
  });

  it("shutdown ends open event streams", async () => {
    const { app, conversation, send, stream } = await start({
      script: () => Array.from({ length: 300 }, (_, i) => [{ text: `${i} ` }, { delayMs: 10 }]).flat(),
    });
    const run = (await send(conversation().id, "x")).json().run as Run;
    const s = await stream(run.id);
    await s.read((fr) => fr.filter((x) => x.data).length >= 2);
    await app.runs!.shutdown();
    expect((await s.read()).ended).toBe(true);
  });

  it("closes a session exactly once when shutdown and delete overlap", async () => {
    const { adapter, stats } = controlledRuntime({ interruptHangs: true, endless: true });
    const { app, conversation, send } = await start({ adapter });
    const c = conversation();
    await send(c.id, "x");
    for (let i = 0; i < 100 && stats.opened === 0; i++) await new Promise((r) => setTimeout(r, 10));
    const down = app.runs!.shutdown();
    app.conversations!.delete(c.id);
    await down;
    await new Promise((r) => setTimeout(r, 50));
    expect(stats.closes).toBe(1);
  });
});

describe("runs: robustness, round 3 (review #74)", () => {
  it("refuses new runs once shutdown has started", async () => {
    const { app, conversation, send } = await start();
    await app.runs!.shutdown();
    const r = await send(conversation().id, "x");
    expect(r.statusCode).toBe(503);
    expect(r.json()).toEqual({ error: "shutting_down" });
    expect(app.runs!.liveCount()).toBe(0);
  });

  it("a session whose close() throws synchronously cannot crash the grace timer or shutdown", async () => {
    let opened = 0;
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: false,
        usesTools: false,
      }),
      resume: () => Promise.reject(new Error("no")),
      start: async () => {
        opened++;
        return {
          externalSessionId: `x-${opened}`,
          setModel: async () => {},
          close: () => {
            throw new Error("sync close failure");
          },
          turn: () => ({
            events: (async function* (): AsyncGenerator<RuntimeEvent> {
              yield { type: "text_delta", text: "a" };
              await new Promise(() => {});
            })(),
            interrupt: () => new Promise<void>(() => {}),
          }),
        };
      },
    };
    const { app, mom, conversation, send, waitRun } = await start({ adapter, graceMs: 50 });
    const run = (await send(conversation().id, "x")).json().run as Run;
    for (let i = 0; i < 100 && opened === 0; i++) await new Promise((r) => setTimeout(r, 10));
    await mom.post(`/api/runs/${run.id}/interrupt`);
    expect((await waitRun(run.id)).status).toBe("interrupted"); // grace timer → settle → close threw, contained
    await send(conversation().id, "y");
    for (let i = 0; i < 100 && opened < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await expect(app.runs!.shutdown()).resolves.toBeUndefined();
  });
});

describe("runs: robustness, round 4 (review #74)", () => {
  function goneOnResume() {
    const stats = { starts: 0, resumes: 0 };
    const session = (id: string): RuntimeSession => ({
      externalSessionId: id,
      setModel: async () => {},
      close: async () => {},
      turn: () => ({
        events: (async function* (): AsyncGenerator<RuntimeEvent> {
          yield { type: "text_delta", text: "ok" };
        })(),
        interrupt: async () => {},
      }),
    });
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: true,
        usesTools: false,
      }),
      start: async () => session(`s-${++stats.starts}`),
      // Slow, then "the runtime lost it" — the run ends meanwhile.
      resume: async () => {
        stats.resumes++;
        await new Promise((r) => setTimeout(r, 150));
        throw new SessionGoneError();
      },
    };
    return { adapter, stats };
  }

  for (const how of ["interrupt", "delete", "shutdown"] as const)
    it(`does not open a new session after the run ended during resume (${how})`, async () => {
      const { adapter, stats } = goneOnResume();
      const { app, mom, conversation, send, waitRun } = await start({ adapter, graceMs: 30 });
      const c = conversation();
      await waitRun((await send(c.id, "하나")).json().run.id);
      expect(stats.starts).toBe(1);
      const run = (await send(c.id, "둘")).json().run as Run;
      for (let i = 0; i < 100 && stats.resumes === 0; i++) await new Promise((r) => setTimeout(r, 5));
      if (how === "interrupt") await mom.post(`/api/runs/${run.id}/interrupt`);
      if (how === "delete") app.conversations!.delete(c.id);
      if (how === "shutdown") await app.runs!.shutdown();
      await new Promise((r) => setTimeout(r, 300));
      expect(stats.starts).toBe(1);
      expect(app.runs!.liveCount()).toBe(0);
    });
});

describe("runs: MCP call tokens (#42)", () => {
  it("each run gets a token scoped to its user and conversation, revoked when the run ends", async () => {
    let seen: string | undefined;
    let duringRun: unknown;
    const tokensRef: { tokens?: { verify: (t: string | undefined) => unknown } } = {};
    const adapter: RuntimeAdapter = {
      id: "claude-code",
      capabilities: () => ({
        models: [{ id: "c", label: "C", efforts: [] }],
        canSwitchModelInSession: false,
        canResume: false,
        usesTools: true,
      }),
      resume: () => Promise.reject(new Error("no")),
      start: async (ctx) => {
        seen = ctx.mcp?.token;
        duringRun = tokensRef.tokens?.verify(ctx.mcp?.token);
        return {
          externalSessionId: "m",
          setModel: async () => {},
          close: async () => {},
          turn: () => ({
            events: (async function* (): AsyncGenerator<RuntimeEvent> {
              yield { type: "text_delta", text: "ok" };
            })(),
            interrupt: async () => {},
          }),
        };
      },
    };
    const { app, f, conversation, send, waitRun } = await start({ adapter });
    tokensRef.tokens = app.runs!.mcpTokens;
    const c = conversation();
    const run = (await send(c.id, "x")).json().run as Run;
    await waitRun(run.id);
    expect(seen).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(duringRun).toMatchObject({ userId: f.users.owner.id, conversationId: c.id, runId: run.id });
    expect(app.runs!.mcpTokens.verify(seen)).toBeUndefined();
  });
});
