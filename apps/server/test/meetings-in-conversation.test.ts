import crypto from "node:crypto";
import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Conversation, CreateMeetingResponse, Message, Run, Share } from "@agentlee/shared";
import { MEETING_MINUTES_PROMPT } from "@agentlee/shared";
import { defaultScript, FakeRuntime } from "../src/runtime/fake.js";
import { knownSecrets } from "../src/secrets/known.js";
import { closers, piece, SPEECH, start } from "./helpers/meeting-app.js";

/**
 * #724: a meeting started in a conversation its owner already has — the same conversation with a card in it, its
 * owner's only from then on; refused, nothing of it changed. The answers' order is held and let go by the tests.
 */
afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length) await closers.pop()!();
});

type App = Awaited<ReturnType<typeof start>>;
const FAMILY = { target: { audience: "family" }, mode: "live" };

const into = (t: App, id: string, body: object = {}, cookie = t.f.cookies.owner) =>
  t.api(cookie, "POST", `/api/conversations/${id}/meeting`, body);
const started = async (t: App, id: string, body: object = {}) => {
  const r = await into(t, id, body);
  expect(r.statusCode, r.body).toBe(201);
  return r.json<CreateMeetingResponse>();
};
const messages = (t: App, id: string) => t.app.conversations!.messages(id, { limit: 100 });
const textOf = (m: { parts: unknown }) =>
  (m.parts as { type: string; text?: string }[]).map((p) => p.text ?? "").join("");
const ended = async (t: App, id: string) => {
  await vi.waitFor(() => expect(t.app.runs!.get(id)!.endedAt).not.toBeNull(), { timeout: 20_000 });
  return t.app.runs!.get(id)!;
};
const send = async (t: App, id: string, text: string, fileIds: string[] = []) => {
  const r = await t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages`, { text, fileIds });
  expect(r.statusCode, r.body).toBe(201);
  return r.json<{ message: Message; assistant: Message; run: Run }>();
};
const ask = async (t: App, id: string, text: string, fileIds: string[] = []) => {
  const sent = await send(t, id, text, fileIds);
  await ended(t, sent.run.id);
  return sent;
};
/** A conversation with one question and its answer. */
const used = async (t: App, text = "가을 바자회에서 준비할 것을 나눠 줘.") => {
  const { id } = (await t.api(t.f.cookies.owner, "POST", "/api/conversations", {})).json<Conversation>();
  return { id, ...(await ask(t, id, text)) };
};
/** All a refused start must leave as it was. */
const state = (t: App, id: string) => ({
  conversation: t.db.$client.prepare("select * from conversations where id = ?").get(id),
  messages: t.db.$client.prepare("select * from messages where conversation_id = ? order by seq").all(id),
  meeting: t.db.$client.prepare("select * from meetings where conversation_id = ?").get(id),
});
const refused = async (t: App, id: string, code: string, status = 409) => {
  const before = state(t, id);
  const r = await into(t, id);
  expect([r.statusCode, r.json().error]).toEqual([status, code]);
  expect(state(t, id)).toEqual(before);
};
const edit = (t: App, id: string, messageId: string) =>
  t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages/${messageId}/edit`, {
    lastSeq: 9999,
    text: "다른 말",
  });
const regenerate = (t: App, id: string, messageId: string) =>
  t.api(t.f.cookies.owner, "POST", `/api/conversations/${id}/messages/${messageId}/regenerate`, {});
const read = async (t: App, id: string) =>
  (await t.api(t.f.cookies.owner, "GET", `/api/conversations/${id}`)).json<Conversation>();
const shareOf = (t: App, kind: "conversations" | "artifacts", id: string, body: object = FAMILY) =>
  t.api(t.f.cookies.owner, "POST", `/api/${kind}/${id}/shares`, body);
const document = async (t: App, id: string, title = "준비 목록") => {
  await ask(t, id, `/artifact markdown ${title}\n# ${title}`);
  return t.app.artifacts!.list(id).find((a) => a.title === title)!.id;
};

describe("starting in a used conversation (C2, C4, C6, C12)", () => {
  it("keeps the address, title, words and settings, puts one card at the end, and makes no other conversation", async () => {
    const t = await start();
    const c = await used(t);
    const was = await read(t, c.id);
    const words = messages(t, c.id).map((m) => [m.id, textOf(m)]);
    const m = await started(t, c.id, { sourceLang: "en", place: "loud_room" });
    expect(m.conversation).toEqual({
      ...was,
      kind: "meeting",
      meetingCardId: expect.any(String),
      meetingCardSeq: messages(t, c.id).at(-1)!.seq,
      updatedAt: expect.any(Number),
    });
    expect(m.meeting).toMatchObject({ conversationId: c.id, status: "recording" });
    const now = messages(t, c.id);
    expect(now.slice(0, -1).map((x) => [x.id, textOf(x)])).toEqual(words);
    expect(now.at(-1)).toMatchObject({ id: m.conversation.meetingCardId, role: "assistant", runtime: null });
    expect(textOf(now.at(-1)!)).toMatch(/^회의 \d+월 \d+일 \d\d:\d\d$/);
    expect(t.db.$client.prepare("select count(*) n from conversations").get()).toEqual({ n: 1 });
    // Read, renamed or set again: the card's place comes with it.
    const place = { meetingCardId: m.conversation.meetingCardId, meetingCardSeq: now.at(-1)!.seq };
    expect(await read(t, c.id)).toMatchObject(place);
    const set = await t.api(t.f.cookies.owner, "PUT", `/api/conversations/${c.id}/settings`, {
      runtime: "claude-code",
    });
    expect(set.json()).toMatchObject(place);
  });

  it("a question while it records goes with the transcript and what was said before, in a session of its own; the minutes end in it", async () => {
    const t = await start({ script: { texts: { 100: "천막은 네 개" } } });
    const c = await used(t);
    const m = await started(t, c.id);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    const sessions = t.runtime.systemPrompts.length;
    await ask(t, c.id, "천막은 몇 개로 정했어?");
    // The session from before the meeting (no meeting rules in it) is not gone on with.
    expect(t.runtime.resumed).toBe(0);
    expect(t.runtime.systemPrompts).toHaveLength(sessions + 1);
    const prompt = t.runtime.systemPrompts.at(-1)!;
    expect(prompt).toContain("# 회의록 모드");
    const turn = t.runtime.turnLog.at(-1)!;
    expect(turn.input).toContain("<meeting_status>");
    expect(turn.input).toContain("천막은 네 개");
    expect(JSON.stringify([prompt, turn])).toContain("가을 바자회에서 준비할 것을 나눠 줘.");
    expect((await t.finish(m, 1)).statusCode).toBe(200);
    expect(await t.settle(c.id)).toMatchObject({ status: "done", errorCode: null });
    const minutes = t.app.meetings!.get(c.id)!.minutesArtifactId!;
    expect(t.app.artifacts!.list(c.id).map((a) => a.id)).toEqual([minutes]);
    // C12: the rule that keeps what is not the meeting's out of them.
    expect(prompt).toContain("회의록에는 대본에 있는 것만 쓴다. 이 대화의 다른 이야기는 넣지 않는다.");
    expect(prompt).not.toContain("이 대화는 회의 녹음이다.");
  });

  it("from then on it is its owner's only: no share, no copy, no public link of it or its documents — but the minutes'", async () => {
    const t = await start({ publicLinks: true });
    const c = await used(t);
    const doc = await document(t, c.id);
    const link = (id: string) =>
      t.api(t.f.cookies.owner, "POST", `/api/artifacts/${id}/public-links`, { version: 1, expiresInDays: 7 });
    const m = await started(t, c.id);
    for (const r of [
      await shareOf(t, "conversations", c.id),
      await shareOf(t, "artifacts", doc),
      await link(doc),
    ])
      expect([r.statusCode, r.json().error]).toEqual([409, "meeting_private"]);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.finish(m, 1);
    await t.settle(c.id);
    const minutes = t.app.meetings!.get(c.id)!.minutesArtifactId!;
    expect((await shareOf(t, "artifacts", minutes)).statusCode).toBe(201);
    expect((await shareOf(t, "conversations", c.id)).json().error).toBe("meeting_private");
    for (const who of [t.f.cookies.shared, t.f.cookies.admin, t.f.cookies.stranger])
      for (const r of [
        await into(t, c.id, {}, who),
        await t.api(who, "GET", `/api/conversations/${c.id}`),
        await t.api(who, "GET", `/api/conversations/${c.id}/messages`),
        await t.api(who, "GET", `/api/meetings/${c.id}/transcript`),
      ])
        expect(r.statusCode).toBe(403);
  });
});

describe("questions once the meeting is over (C13)", () => {
  const WORDS = "천막은 네 개";
  const inputOf = async (t: App, id: string, text: string) => {
    await ask(t, id, text);
    const { input } = t.runtime.turnLog.findLast((x) => x.input.startsWith(text))!;
    return input.slice(text.length);
  };
  /** One line of its state, that says the transcript can be read — and nothing said in the meeting. */
  const stateAlone = (note: string, state: string) => {
    expect(note).toMatch(
      new RegExp(
        `^\\n\\n<meeting_status>\\n회의 상태: ${state} · [^\\n]*meeting_transcript[^\\n]*\\n</meeting_status>$`,
      ),
    );
    expect(note).not.toContain("external_content");
    expect(note).not.toContain("천막");
  };
  const heard = async (t: App) => {
    const c = await used(t);
    const m = await started(t, c.id);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.idle();
    return { id: c.id, m };
  };

  it("done and stopped: the state alone, the transcript read with its tool; while it records, as ever", async () => {
    const t = await start({ script: { texts: { 100: WORDS } } });
    const a = await heard(t);
    expect(await inputOf(t, a.id, "몇 개야?")).toContain(
      `최근 받아쓴 구간:\n<external_content source="meeting">`,
    );
    await t.finish(a.m, 1);
    expect((await t.settle(a.id))?.status).toBe("done");
    stateAlone(await inputOf(t, a.id, "끝나고 묻기"), "완료");
    await ask(t, a.id, "/meeting search 천막");
    expect(textOf(messages(t, a.id).at(-1)!)).toContain("[00:00]");
    const b = await heard(t);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${b.id}/stop`, { reason: "user" });
    stateAlone(await inputOf(t, b.id, "멈춘 뒤 묻기"), "멈춤");
  });

  it("the minutes failed: the state alone; made again, their own request has the newest lines as before", async () => {
    const failing = new FakeRuntime({
      runTools: true,
      script: (input, memory) =>
        input.text === MEETING_MINUTES_PROMPT ? [{ fail: "boom" }] : defaultScript(input, memory),
    });
    const t = await start({ script: { texts: { 100: WORDS } }, runtime: failing });
    const a = await heard(t);
    await t.finish(a.m, 1);
    expect((await t.settle(a.id))?.status).toBe("failed");
    stateAlone(await inputOf(t, a.id, "실패한 뒤 묻기"), "실패");
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${a.id}/minutes`, { attempt: 0 });
    await t.settle(a.id);
    const requests = t.runtime.turnLog.filter((x) => x.input.startsWith(MEETING_MINUTES_PROMPT));
    expect(requests).toHaveLength(2);
    for (const r of requests) {
      expect(r.input).toContain("회의 상태: 정리 중");
      expect(r.input).toContain(WORDS);
    }
  });

  it("a meeting from before the card: the same", async () => {
    const t = await start();
    for (const [end, state] of [
      ["stopped", "멈춤"],
      ["failed", "실패"],
    ] as const) {
      const id = t.app.meetings!.recordStopped(t.f.users.owner.id, end);
      expect(await read(t, id)).not.toHaveProperty("meetingCardId");
      stateAlone(await inputOf(t, id, "옛 회의에 묻기"), state);
    }
  });
});

describe("refused, the conversation is as it was (C7, C8)", () => {
  it("a reply being written, a schedule's or a copied conversation, a meeting already there, one recording, the switch", async () => {
    const t = await start();
    const store = t.app.conversations!;
    const c = await used(t);
    const gate = `start-${crypto.randomUUID().slice(0, 8)}`;
    const going = await send(t, c.id, `/gate ${gate}`);
    await vi.waitFor(() => expect(t.runtime.turnLog.at(-1)?.input).toBe(`/gate ${gate}`));
    await vi.waitFor(() => expect(textOf(messages(t, c.id).at(-1)!)).toContain("기다릴게요"));
    await refused(t, c.id, "meeting_reply_running");
    const other = store.create(t.f.users.owner.id);
    await ask(t, other.id, `/release ${gate}`);
    await ended(t, going.run.id);

    for (const kind of ["schedule", "fork"] as const) {
      const made = store.create(t.f.users.owner.id, { title: "가져온 것", kind });
      store.append(made.id, { role: "assistant", parts: [{ type: "text", text: "결과" }] });
      await refused(t, made.id, "meeting_not_here");
    }
    // Mine recording elsewhere; then another's.
    const mine = await t.create();
    await refused(t, c.id, "meeting_open");
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${mine.conversation.id}/stop`, { reason: "user" });
    await refused(t, mine.conversation.id, "meeting_here_already");
    const theirs = t.app.meetings!.create(t.f.users.admin.id, { settings: null, fallback: false });
    await refused(t, c.id, "meeting_busy");
    t.app.meetings!.stop(theirs.conversation.id, "meeting_stopped_by_user");
    t.app.meetings!.setEnabled(false);
    await refused(t, c.id, "meeting_disabled", 403);
    t.app.meetings!.setEnabled(true);
    await started(t, c.id);
  });

  it("shared with the family in any way — it or a document of it, fixed or live, all or some — until that is turned off; a public link stays", async () => {
    const t = await start({ publicLinks: true });
    const c = await used(t);
    const doc = await document(t, c.id);
    const made = await t.api(t.f.cookies.owner, "POST", `/api/artifacts/${doc}/public-links`, {
      version: 1,
      expiresInDays: 7,
    });
    expect(made.statusCode, made.body).toBe(201);
    const some = { audience: "users", userIds: [t.f.users.shared.id] };
    for (const [kind, id, body] of [
      ["conversations", c.id, FAMILY],
      ["conversations", c.id, { target: some, mode: "snapshot", boundaryMessageId: c.assistant.id }],
      ["artifacts", doc, { target: some, mode: "live" }],
      ["artifacts", doc, { target: { audience: "family" }, mode: "snapshot" }],
    ] as const) {
      const s = await shareOf(t, kind, id, body);
      expect(s.statusCode, s.body).toBe(201);
      await refused(t, c.id, "meeting_shared_here");
      const off = await t.api(t.f.cookies.owner, "DELETE", `/api/shares/${s.json<Share>().id}`);
      expect(off.statusCode).toBe(200);
    }
    await started(t, c.id);
    const open = await t.app.inject({
      url: made.json<{ path: string }>().path,
      headers: { host: "localhost:3000" },
    });
    expect([open.statusCode, open.body.includes("준비 목록")]).toEqual([200, true]);
    // The other order: the start first — the share is refused (and a share turned off cannot be changed back on).
    expect((await shareOf(t, "conversations", c.id)).json().error).toBe("meeting_private");
  });

  it("one meeting for good: after a finished one, and after one that stopped with no sound; late pieces of it are refused", async () => {
    const t = await start({ script: { texts: { 100: "첫 안건" } } });
    const c = await used(t);
    const m = await started(t, c.id);
    await t.upload(m, 1, piece(SPEECH(100)));
    await t.finish(m, 1);
    await t.settle(c.id);
    await refused(t, c.id, "meeting_here_already");
    // Its answer was lost: nothing came, stopped after 150 s (the page that started it may still try).
    const d = await used(t);
    const silent = await started(t, d.id);
    t.clock.t += 151_000;
    await t.idle();
    expect((await t.view(d.id)).status).toBe("stopped");
    await refused(t, d.id, "meeting_here_already");
    const late = await t.put(d.id, 1, piece(SPEECH(100)), { session: silent.recorderSession });
    expect([late.statusCode, late.json().error]).toEqual([409, "meeting_not_recording"]);
    expect((await t.finish(silent, 1)).statusCode).toBe(409);
    // …and one with words keeps them.
    const e = await used(t);
    const heard = await started(t, e.id);
    await t.upload(heard, 1, piece(SPEECH(100)));
    await t.idle();
    const words = (await t.segments(e.id)).map((s) => s.text);
    expect(words.join()).toContain("첫 안건");
    t.clock.t += 151_000;
    await t.idle();
    expect((await t.put(e.id, 2, piece(SPEECH(7)), { session: heard.recorderSession })).statusCode).toBe(409);
    expect((await t.finish(heard, 2)).statusCode).toBe(409);
    expect((await t.segments(e.id)).map((s) => s.text)).toEqual(words);
  });
});

describe("the card stays in the history (C9, C10, C11)", () => {
  const isKept = async (t: App, id: string, before: { message: Message; assistant: Message }) => {
    const was = state(t, id);
    for (const r of [await edit(t, id, before.message.id), await regenerate(t, id, before.assistant.id)])
      expect(r.statusCode).toBe(409);
    expect((await edit(t, id, before.message.id)).json().error).toBe("meeting_card");
    expect(state(t, id)).toEqual(was);
  };

  it("nothing before it is changed — nor itself made again; after it, as ever", async () => {
    const t = await start();
    const c = await used(t);
    const m = await started(t, c.id);
    const card = m.conversation.meetingCardId!;
    await isKept(t, c.id, c);
    expect((await regenerate(t, c.id, card)).json().error).toBe("meeting_card");
    const q = await ask(t, c.id, "안내문은 누가 해?");
    await isKept(t, c.id, c);
    const again = await regenerate(t, c.id, q.assistant.id);
    expect(again.statusCode, again.body).toBe(200);
    await ended(t, again.json<{ run: Run }>().run.id);
    const changed = await edit(t, c.id, q.message.id);
    expect(changed.statusCode, changed.body).toBe(200);
    await ended(t, changed.json<{ run: Run }>().run.id);
    expect(messages(t, c.id).map((x) => x.id)).toContain(card);
    expect((await read(t, c.id)).meetingCardId).toBe(card);
  });

  it("its words masked later: its place is known all the same", async () => {
    const t = await start({ app: { rescrub: { delayMs: 0 } } });
    const c = await used(t);
    const card = (await started(t, c.id)).conversation.meetingCardId!;
    const parts = () => JSON.stringify(t.app.conversations!.message(c.id, card)!.parts);
    const was = parts();
    const secret = '"type":"text","text":"회의 ';
    knownSecrets.add(secret);
    closers.push(() => knownSecrets.remove(secret));
    await vi.waitFor(() => expect(parts()).not.toBe(was), { timeout: 10_000 });
    expect(parts()).not.toContain("회의 ");
    await isKept(t, c.id, c);
    expect((await read(t, c.id)).meetingCardId).toBe(card);
  });

  it("a new conversation's meeting has its card too; an older meeting has none, and its words are changed as before", async () => {
    const t = await start();
    const m = await t.create();
    const only = messages(t, m.conversation.id);
    expect(only.map((x) => x.id)).toEqual([m.conversation.meetingCardId]);
    expect(textOf(only[0]!)).toBe(m.conversation.title);
    await t.api(t.f.cookies.owner, "POST", `/api/meetings/${m.conversation.id}/stop`, { reason: "user" });
    const old = t.app.meetings!.recordStopped(t.f.users.owner.id);
    const q = await ask(t, old, "안건이 뭐였어?");
    expect(await read(t, old)).not.toHaveProperty("meetingCardId");
    expect((await edit(t, old, q.message.id)).statusCode).toBe(200);
    // As a version from before the card reads it: an answer with one line of text, in a meeting's conversation.
    const row = t.db.$client
      .prepare("select role, status, parts from messages where id = ?")
      .get(m.conversation.meetingCardId) as { role: string; status: string; parts: string };
    expect(row).toMatchObject({ role: "assistant", status: "complete" });
    expect(JSON.parse(row.parts)).toEqual([{ type: "text", text: m.conversation.title }]);
    expect((await shareOf(t, "conversations", m.conversation.id)).json().error).toBe("meeting_private");
  });
});

describe("a family member's copy of a shared conversation (C6)", () => {
  /** The copy's file held while it is being written, until `release` (as fork-copy.test.ts does). */
  const holdCopy = () => {
    const real = fs.write as unknown as (...a: unknown[]) => void;
    let release!: () => void;
    let reached!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const held = new Promise<void>((r) => (reached = r));
    vi.spyOn(fs, "write").mockImplementation(((...a: unknown[]) => {
      if (!(Buffer.isBuffer(a[1]) && a[1].length === 1024 * 1024)) return real(...a);
      reached();
      void gate.then(() => real(...a));
    }) as never);
    return { held, release };
  };
  const withFile = async (t: App) => {
    const c = await used(t);
    const tmp = t.app.files!.tempFile();
    fs.writeFileSync(tmp, "글", { mode: 0o600 });
    const file = await t.app.files!.add({
      userId: t.f.users.owner.id,
      conversationId: c.id,
      uploadId: crypto.randomUUID(),
      name: "a.txt",
      kind: "txt",
      bytes: 3,
      sha256: crypto.createHash("sha256").update("글").digest("hex"),
      tmp,
    });
    await ask(t, c.id, "이 파일 봐 줘", [file.id]);
    return { ...c, share: (await shareOf(t, "conversations", c.id)).json<Share>() };
  };
  const copies = (t: App) =>
    t.db.$client.prepare("select id from conversations where kind = 'fork'").all() as { id: string }[];

  it("is checked again when it is stored", async () => {
    const t = await start();
    const c = await withFile(t);
    const h = holdCopy();
    const copy = t.api(t.f.cookies.shared, "POST", `/api/shares/${c.share.id}/fork`, {});
    await h.held;
    await refused(t, c.id, "meeting_shared_here");
    await t.api(t.f.cookies.owner, "DELETE", `/api/shares/${c.share.id}`);
    await started(t, c.id);
    h.release();
    expect((await copy).statusCode).toBe(403);
    expect(copies(t)).toEqual([]);
    expect((await t.api(t.f.cookies.shared, "GET", `/api/conversations/${c.id}`)).statusCode).toBe(403);
  });

  it("…by the conversation's kind", async () => {
    const t = await start();
    const c = await withFile(t);
    const h = holdCopy();
    const copy = t.api(t.f.cookies.shared, "POST", `/api/shares/${c.share.id}/fork`, {});
    await h.held;
    // A meeting's conversation.
    expect(t.app.conversations!.becomeMeeting(c.id)).toBe(true);
    h.release();
    expect((await copy).statusCode).toBe(403);
    expect(copies(t)).toEqual([]);
  });

  it("one stored before the meeting keeps what was shared then, and nothing of the meeting", async () => {
    const t = await start();
    const c = await withFile(t);
    const made = await t.api(t.f.cookies.shared, "POST", `/api/shares/${c.share.id}/fork`, {});
    expect(made.statusCode, made.body).toBe(201);
    await t.api(t.f.cookies.owner, "DELETE", `/api/shares/${c.share.id}`);
    const card = (await started(t, c.id)).conversation.meetingCardId!;
    const copy = copies(t)[0]!.id;
    expect(messages(t, copy).map((m) => m.id)).not.toContain(card);
    expect(messages(t, copy).map(textOf).join()).not.toMatch(/회의 \d+월/);
  });
});
