import { afterEach, describe, expect, it } from "vitest";
import {
  autoTitle,
  Conversation,
  CSRF_HEADER,
  Message,
  publicParts,
  StreamEvent,
  type MessagePart,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { createFamily } from "./helpers/permission-matrix.js";

type App = Awaited<ReturnType<typeof buildApp>>;
const apps: App[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function start() {
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), { db, logger: false });
  apps.push(app);
  const f = await createFamily(app);
  const as = (cookie: string) => {
    const h = { host: "localhost:3000", cookie };
    const w = { ...h, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };
    return {
      get: (url: string) => app.inject({ url, headers: h }),
      post: (url: string, payload: object = {}) => app.inject({ method: "POST", url, headers: w, payload }),
      patch: (url: string, payload: object) => app.inject({ method: "PATCH", url, headers: w, payload }),
      del: (url: string) => app.inject({ method: "DELETE", url, headers: w }),
    };
  };
  return { app, db, f, store: app.conversations!, mom: as(f.cookies.owner), son: as(f.cookies.shared) };
}
const parseList = (body: unknown) =>
  (body as { items: unknown[]; nextCursor: string | null }).items.map((c) => Conversation.parse(c));

describe("conversations", () => {
  it("creates, lists only your own, names from the first message, renames, pins", async () => {
    const { mom, son } = await start();
    const c = Conversation.parse((await mom.post("/api/conversations")).json());
    expect(c.title).toBe("새 대화");
    await mom.post(`/api/conversations/${c.id}/messages`, { text: "광합성이 뭐야? 쉽게 알려줘." });
    expect(Conversation.parse((await mom.get(`/api/conversations/${c.id}`)).json()).title).toBe(
      "광합성이 뭐야?",
    );
    // A later message does not rename it.
    await mom.post(`/api/conversations/${c.id}/messages`, { text: "다른 질문" });
    expect(Conversation.parse((await mom.get(`/api/conversations/${c.id}`)).json()).title).toBe(
      "광합성이 뭐야?",
    );

    await son.post("/api/conversations", { title: "아들 대화" });
    expect(parseList((await mom.get("/api/conversations")).json()).map((x) => x.id)).toEqual([c.id]);
    expect(parseList((await son.get("/api/conversations")).json()).map((x) => x.title)).toEqual([
      "아들 대화",
    ]);

    await mom.patch(`/api/conversations/${c.id}`, { title: "숙제" });
    const renamed = Conversation.parse((await mom.get(`/api/conversations/${c.id}`)).json());
    expect(renamed.title).toBe("숙제");
    expect((await mom.patch(`/api/conversations/${c.id}`, {})).statusCode).toBe(400);
  });

  it("sorts pinned first then most recent, searches titles and message text, paginates", async () => {
    const { mom, store, f } = await start();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const c = store.create(f.users.owner.id, { title: `대화 ${i}` });
      store.append(c.id, {
        role: "user",
        parts: [{ type: "text", text: i === 2 ? "고양이 사료 추천" : "안녕" }],
      });
      ids.push(c.id);
      await new Promise((r) => setTimeout(r, 2));
    }
    await mom.patch(`/api/conversations/${ids[1]}`, { pinned: true });
    const all = parseList((await mom.get("/api/conversations")).json()).map((c) => c.id);
    expect(all).toEqual([ids[1], ids[4], ids[3], ids[2], ids[0]]);
    expect(parseList((await mom.get("/api/conversations?pinned=true")).json()).map((c) => c.id)).toEqual([
      ids[1],
    ]);
    expect(
      parseList((await mom.get(`/api/conversations?q=${encodeURIComponent("고양이")}`)).json()).map(
        (c) => c.id,
      ),
    ).toEqual([ids[2]]);
    expect(
      parseList((await mom.get(`/api/conversations?q=${encodeURIComponent("대화 3")}`)).json()).map(
        (c) => c.id,
      ),
    ).toEqual([ids[3]]);
    // LIKE wildcards are literal.
    expect(parseList((await mom.get("/api/conversations?q=%25")).json())).toEqual([]);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const r: unknown = (
        await mom.get(`/api/conversations?limit=2${cursor ? `&cursor=${cursor}` : ""}`)
      ).json();
      seen.push(...parseList(r).map((c) => c.id));
      cursor = (r as { nextCursor: string | null }).nextCursor;
    } while (cursor);
    expect(seen).toEqual(all);
  });

  it("a new name moves nothing: the order and the time stay (#712)", async () => {
    const { mom, store, f } = await start();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.unshift(store.create(f.users.owner.id, { title: `대화 ${i}` }).id);
      await new Promise((r) => setTimeout(r, 2));
    }
    const before = parseList((await mom.get("/api/conversations")).json());
    expect(before.map((c) => c.id)).toEqual(ids);
    const renamed = Conversation.parse(
      (await mom.patch(`/api/conversations/${ids[2]}`, { title: "바꾼 이름" })).json(),
    );
    expect([renamed.title, renamed.updatedAt]).toEqual(["바꾼 이름", before[2]!.updatedAt]);
    expect(parseList((await mom.get("/api/conversations")).json())).toEqual([before[0], before[1], renamed]);
  });

  it("keeps conversations apart: a message id from another conversation is not found", async () => {
    const { mom } = await start();
    const a = Conversation.parse((await mom.post("/api/conversations")).json());
    const b = Conversation.parse((await mom.post("/api/conversations")).json());
    const ma = Message.parse(
      (await mom.post(`/api/conversations/${a.id}/messages`, { text: "A의 질문" })).json().message,
    );
    await mom.post(`/api/conversations/${b.id}/messages`, { text: "B의 질문" });
    const listB = (await mom.get(`/api/conversations/${b.id}/messages`)).json().items as Message[];
    expect(listB.filter((m) => m.role === "user").map((m) => m.parts)).toEqual([
      [{ type: "text", text: "B의 질문" }],
    ]);
    expect(
      (await mom.post(`/api/conversations/${b.id}/messages/${ma.id}/edit`, { lastSeq: 9999, text: "x" }))
        .statusCode,
    ).toBe(404);
    expect((await mom.get(`/api/conversations/${b.id}/messages/${ma.id}/versions`)).statusCode).toBe(404);
  });

  it("pages messages oldest → newest with a `before` cursor", async () => {
    const { mom, store, f } = await start();
    const c = store.create(f.users.owner.id);
    for (let i = 1; i <= 7; i++)
      store.append(c.id, { role: "user", parts: [{ type: "text", text: `m${i}` }] });
    const p1 = (await mom.get(`/api/conversations/${c.id}/messages?limit=3`)).json();
    expect(p1.items.map((m: Message) => m.seq)).toEqual([5, 6, 7]);
    const p2 = (await mom.get(`/api/conversations/${c.id}/messages?limit=3&before=${p1.nextBefore}`)).json();
    expect(p2.items.map((m: Message) => m.seq)).toEqual([2, 3, 4]);
    const p3 = (await mom.get(`/api/conversations/${c.id}/messages?limit=3&before=${p2.nextBefore}`)).json();
    expect(p3.items.map((m: Message) => m.seq)).toEqual([1]);
    expect(p3.nextBefore).toBeNull();
  });
});

describe("edit and regenerate", () => {
  it("edit cuts off later messages, keeps them as versions, bumps the revision, invalidates runtime sessions", async () => {
    const { mom, store, f } = await start();
    const c = store.create(f.users.owner.id);
    const q1 = store.append(c.id, { role: "user", parts: [{ type: "text", text: "질문 1" }] });
    store.append(c.id, { role: "assistant", parts: [{ type: "text", text: "답 1" }], runtime: "codex" });
    store.append(c.id, { role: "user", parts: [{ type: "text", text: "질문 2" }] });
    store.saveSession({
      conversationId: c.id,
      runtime: "codex",
      externalSessionId: "thread-1",
      lastMessageId: q1.id,
      conversationRevision: 0,
    });
    expect(store.sessions(c.id)).toHaveLength(1);

    const r = await mom.post(`/api/conversations/${c.id}/messages/${q1.id}/edit`, {
      lastSeq: 9999,
      text: "고친 질문 1",
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().revision).toBe(1);
    const edited = Message.parse(r.json().message);
    expect(edited).toMatchObject({ replaces: q1.id, revision: 1, seq: 4 });
    const list = (await mom.get(`/api/conversations/${c.id}/messages`)).json().items as Message[];
    // The edited question, then the reply being generated for it (no runtime here, so it failed at once).
    expect(list.map((m) => [m.role, m.parts[0]])).toEqual([
      ["user", { type: "text", text: "고친 질문 1" }],
      ["assistant", undefined],
    ]);
    expect(store.sessions(c.id)).toEqual([]);
    const versions = (await mom.get(`/api/conversations/${c.id}/messages/${edited.id}/versions`)).json()
      .items as Message[];
    expect(versions.map((m) => m.id)).toEqual([q1.id, edited.id]);
    // The old version is not editable any more; an assistant message is not editable at all.
    expect(
      (await mom.post(`/api/conversations/${c.id}/messages/${q1.id}/edit`, { lastSeq: 9999, text: "x" }))
        .statusCode,
    ).toBe(404);
    expect(Conversation.parse((await mom.get(`/api/conversations/${c.id}`)).json()).revision).toBe(1);
  });

  it("regenerate replaces the assistant reply with a pending one for the runtime to fill", async () => {
    const { mom, store, f } = await start();
    const c = store.create(f.users.owner.id);
    const q = store.append(c.id, { role: "user", parts: [{ type: "text", text: "질문" }] });
    const a = store.append(c.id, {
      role: "assistant",
      parts: [{ type: "text", text: "답" }],
      runtime: "claude-code",
      model: "opus",
    });
    const r = await mom.post(`/api/conversations/${c.id}/messages/${a.id}/regenerate`);
    expect(r.json().message).toBeNull();
    const m = Message.parse(r.json().assistant);
    // Without a runtime the run fails at once; the reply keeps its runtime and model for the next try.
    expect(m).toMatchObject({
      role: "assistant",
      status: "error",
      parts: [],
      replaces: a.id,
      runtime: "claude-code",
      model: "opus",
    });
    const list = (await mom.get(`/api/conversations/${c.id}/messages`)).json().items as Message[];
    expect(list.map((x) => x.id)).toEqual([q.id, m.id]);
    expect((await mom.post(`/api/conversations/${c.id}/messages/${q.id}/regenerate`)).statusCode).toBe(404);
  });

  type Later = "user" | "answer" | "card" | "divider";
  /** A question (with a file) and its answer, then what `later` names, each with an item of MEMORY.md citing it. */
  async function followed(later: Later[]) {
    const s = await start();
    const { app, db, store, f, mom } = s;
    const c = store.create(f.users.owner.id);
    // (Another conversation, longer: its messages are not this one's.)
    const other = store.create(f.users.owner.id);
    for (let i = 0; i < 9; i++)
      store.append(other.id, { role: "user", parts: [{ type: "text", text: "딴 말" }] });
    const q = store.append(c.id, { role: "user", parts: [{ type: "text", text: "질문" }] });
    db.$client
      .prepare(
        `insert into files (id, user_id, conversation_id, message_id, name, kind, media_type, bytes, sha256, created_at)
         values ('f-600', ?, ?, ?, '표.pdf', 'pdf', 'application/pdf', 1, 'x', 1)`,
      )
      .run(f.users.owner.id, c.id, q.id);
    const a = store.append(c.id, { role: "assistant", parts: [{ type: "text", text: "답" }] });
    const parts: Record<Later, MessagePart[]> = {
      user: [{ type: "text", text: "다른 창에서 보낸 말" }],
      answer: [{ type: "text", text: "예약 결과" }],
      card: [{ type: "research", jobId: "r-600" }],
      divider: [
        { type: "divider", kind: "runtime_switch", label: "여기부터 Codex", runtime: "codex", model: "m" },
      ],
    };
    for (const what of later) {
      const role = { user: "user", answer: "assistant", card: "assistant", divider: "system" } as const;
      const m = store.append(c.id, { role: role[what], parts: parts[what] });
      const doc = app.memory!.store.ensure(f.users.owner.id, "memory");
      const sources = [{ messageId: m.id, revision: m.revision, conversationId: c.id }];
      app.memory!.store.addItems(doc, [{ text: `${what}에서 나온 기억`, author: "tool", sources }], "tool");
    }
    const last = store.messages(c.id, { limit: 10 }).at(-1)!;
    store.saveSession({
      ...{ conversationId: c.id, runtime: "codex", externalSessionId: "thread-1" },
      ...{ lastMessageId: last.id, conversationRevision: 0 },
    });
    /** Every row a regenerate or an edit could make or change. */
    const rows = () =>
      ["conversations", "messages", "runs", "run_events", "runtime_sessions", "files"]
        .concat(["memory_documents", "memory_versions", "memory_items", "memory_item_sources"])
        .map((t) => [t, db.$client.prepare(`select * from ${t}`).all()] as const);
    const memory = () =>
      app.memory!.store.content(app.memory!.store.doc(f.users.owner.id, "memory")).split("\n");
    const again = () => mom.post(`/api/conversations/${c.id}/messages/${a.id}/regenerate`);
    /** The question changed on a screen that shows the conversation up to `lastSeq`. */
    const change = (lastSeq: number) =>
      mom.post(`/api/conversations/${c.id}/messages/${q.id}/edit`, { text: "고친 질문", lastSeq });
    /** The message the file is of. */
    const fileOf = () => app.files!.get("f-600")!.messageId;
    return { ...s, c, q, a, last, rows, memory, again, change, fileOf };
  }

  const SAID: [string, Later[]][] = [
    ["a message", ["user"]],
    ["an answer (a schedule's result)", ["answer"]],
    ["a question and its 깊이 조사 card", ["user", "card"]],
    ["a divider, then a message", ["divider", "user"]],
  ];
  it.each(SAID)(
    "#600: regenerate of an answer followed by %s is refused, nothing changed",
    async (_, later) => {
      const t = await followed(later);
      const before = t.rows();
      expect(before.filter(([, r]) => !r.length).map(([name]) => name)).toEqual(["runs", "run_events"]);
      for (let i = 0; i < 2; i++) {
        const r = await t.again();
        expect([r.statusCode, r.json()]).toEqual([409, { error: "later_message" }]);
        expect(t.rows()).toEqual(before);
      }
      expect(t.memory()).toHaveLength(later.length);
    },
  );

  it("#600: a divider alone after the answer, or a message no longer in the conversation: made again", async () => {
    const t = await followed(["divider"]);
    const r = await t.again();
    expect([r.statusCode, r.json().assistant.replaces]).toEqual([200, t.a.id]);
    // Its question changed (the cut rows stay as versions): the new answer is the last word.
    const u = await followed(["user"]);
    const [q] = u.store.messages(u.c.id, { limit: 10 });
    u.store.edit(u.c.id, q!.id, "고친 질문");
    const a2 = u.store.append(u.c.id, { role: "assistant", parts: [{ type: "text", text: "새 답" }] });
    expect((await u.again()).statusCode).toBe(404);
    const again = await u.mom.post(`/api/conversations/${u.c.id}/messages/${a2.id}/regenerate`);
    expect([again.statusCode, again.json().assistant.replaces]).toEqual([200, a2.id]);
    // Whatever took a later message out of the history: it does not count.
    const v = await followed(["user"]);
    v.db.$client.prepare("update messages set active = 0 where conversation_id = ? and seq = 3").run(v.c.id);
    expect((await v.again()).statusCode).toBe(200);
  });

  it.each(SAID)(
    "#606: %s the screen does not show: an edit is refused, nothing changed",
    async (_, later) => {
      const t = await followed(later);
      const before = t.rows();
      for (let i = 0; i < 2; i++) {
        const r = await t.change(t.a.seq);
        expect([r.statusCode, r.json()]).toEqual([409, { error: "unseen_message" }]);
        expect(t.rows()).toEqual(before);
      }
      expect([t.memory().length, t.fileOf()]).toEqual([later.length, t.q.id]);
      // Shown to the end: changed. What was said after leaves the memory with it, the file goes to the new version.
      const r = await t.change(t.last.seq);
      expect([r.statusCode, r.json().message.replaces]).toEqual([200, t.q.id]);
      expect([t.memory().filter(Boolean), t.fileOf()]).toEqual([[], r.json().message.id]);
    },
  );

  it("#606: only a divider, or a message no longer in the conversation, is not shown: changed", async () => {
    const t = await followed(["divider"]);
    expect((await t.change(t.a.seq)).statusCode).toBe(200);
    const u = await followed(["user"]);
    u.db.$client.prepare("update messages set active = 0 where conversation_id = ? and seq = 3").run(u.c.id);
    expect((await u.change(u.a.seq)).statusCode).toBe(200);
  });
});

describe("runtime session checkpoints", () => {
  it("refuses a session that reflects an older revision or a message of another conversation", async () => {
    const { store, f } = await start();
    const a = store.create(f.users.owner.id);
    const b = store.create(f.users.owner.id);
    const qa = store.append(a.id, { role: "user", parts: [{ type: "text", text: "a" }] });
    const qb = store.append(b.id, { role: "user", parts: [{ type: "text", text: "b" }] });
    const save = (over: object) =>
      store.saveSession({
        conversationId: a.id,
        runtime: "codex",
        externalSessionId: "t",
        lastMessageId: qa.id,
        conversationRevision: 0,
        ...over,
      });
    expect(() => save({ lastMessageId: qb.id })).toThrow(/active message of this conversation/);
    expect(() => save({ lastMessageId: "nope" })).toThrow(/active message/);
    store.edit(a.id, qa.id, "a2"); // revision 1; qa is no longer active
    expect(() => save({ lastMessageId: null })).toThrow(/older revision/);
    expect(() => save({ lastMessageId: qa.id, conversationRevision: 1 })).toThrow(/active message/);
    expect(store.sessions(a.id)).toEqual([]);
    expect(save({ lastMessageId: null, conversationRevision: 1 }).conversationRevision).toBe(1);
  });

  it("regenerate keeps the connection of the reply it replaces", async () => {
    const { store, f } = await start();
    const c = store.create(f.users.owner.id);
    store.append(c.id, { role: "user", parts: [{ type: "text", text: "q" }] });
    const a = store.append(c.id, {
      role: "assistant",
      parts: [{ type: "text", text: "a" }],
      runtime: "codex",
      connectionId: "connection-1",
    });
    expect(store.regenerate(c.id, a.id)!.connectionId).toBe("connection-1");
  });

  it("returns no next cursor on the last page, even with gaps in seq", async () => {
    const { mom, store, f } = await start();
    const c = store.create(f.users.owner.id);
    for (let i = 1; i <= 3; i++)
      store.append(c.id, { role: "user", parts: [{ type: "text", text: `m${i}` }] });
    const exact = (await mom.get(`/api/conversations/${c.id}/messages?limit=3`)).json();
    expect(exact.items).toHaveLength(3);
    expect(exact.nextBefore).toBeNull();
    // Edit the 2nd message: seq 2 and 3 leave the history, the new one is seq 4 → active seq 1, 4.
    const m2 = store.messages(c.id, { limit: 10 })[1]!;
    store.edit(c.id, m2.id, "m2'");
    const p1 = (await mom.get(`/api/conversations/${c.id}/messages?limit=1`)).json();
    expect(p1.items.map((m: Message) => m.seq)).toEqual([4]);
    const p2 = (await mom.get(`/api/conversations/${c.id}/messages?limit=1&before=${p1.nextBefore}`)).json();
    expect(p2.items.map((m: Message) => m.seq)).toEqual([1]);
    expect(p2.nextBefore).toBeNull();
  });
});

describe("reasoning is internal", () => {
  const parts: MessagePart[] = [
    { type: "reasoning", text: "SECRET-THOUGHT 사용자를 어떻게 설득할까" },
    { type: "text", text: "공개 답변" },
  ];

  it("never appears in API responses or search", async () => {
    const { mom, store, f } = await start();
    const c = store.create(f.users.owner.id, { title: "t" });
    const m = store.append(c.id, { role: "assistant", parts });
    const list = await mom.get(`/api/conversations/${c.id}/messages`);
    expect(list.body).not.toContain("SECRET-THOUGHT");
    expect(list.json().items[0].parts).toEqual([{ type: "text", text: "공개 답변" }]);
    expect((await mom.get(`/api/conversations/${c.id}/messages/${m.id}/versions`)).body).not.toContain(
      "SECRET",
    );
    expect(parseList((await mom.get("/api/conversations?q=SECRET-THOUGHT")).json())).toEqual([]);
    expect(
      parseList((await mom.get(`/api/conversations?q=${encodeURIComponent("공개")}`)).json()),
    ).toHaveLength(1);
  });

  it("is dropped by publicParts and refused in stream part updates", () => {
    expect(publicParts(parts)).toEqual([{ type: "text", text: "공개 답변" }]);
    expect(
      StreamEvent.safeParse({ type: "part_update", messageId: "m", partIndex: 0, part: parts[0] }).success,
    ).toBe(false);
    expect(StreamEvent.parse({ type: "delta", messageId: "m", partIndex: 0, text: "가" }).type).toBe("delta");
  });
});

describe("delete", () => {
  it("removes messages and runtime sessions, running extension hooks in the same transaction", async () => {
    const { mom, db, store, f } = await start();
    const c = store.create(f.users.owner.id);
    store.append(c.id, { role: "user", parts: [{ type: "text", text: "x" }] });
    store.saveSession({
      conversationId: c.id,
      runtime: "codex",
      externalSessionId: "t",
      lastMessageId: null,
      conversationRevision: 0,
    });
    const called: string[] = [];
    store.onDelete((id) => called.push(id));
    expect((await mom.del(`/api/conversations/${c.id}`)).statusCode).toBe(200);
    expect(called).toEqual([c.id]);
    const count = (table: string) =>
      (
        db.$client.prepare(`select count(*) n from ${table} where conversation_id = ?`).get(c.id) as {
          n: number;
        }
      ).n;
    expect([count("messages"), count("runtime_sessions")]).toEqual([0, 0]);
    expect((await mom.get(`/api/conversations/${c.id}`)).statusCode).toBe(404);

    // A failing hook (e.g. a file that cannot be removed) leaves everything in place.
    const d = store.create(f.users.owner.id);
    store.onDelete(() => {
      throw new Error("hook failed");
    });
    expect(() => store.delete(d.id)).toThrow("hook failed");
    expect(store.get(d.id)).toBeDefined();
  });
});

describe("autoTitle", () => {
  it("takes the first sentence, trims long text by characters (not bytes)", () => {
    expect(autoTitle("  안녕?  반가워  ")).toBe("안녕?");
    expect(autoTitle("가".repeat(50))).toBe(`${"가".repeat(39)}…`);
    expect(autoTitle("   ")).toBe("새 대화");
  });
});
