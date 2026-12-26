import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { CSRF_HEADER, type Message, type MessagePart, type Run } from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry, type RuntimeSession, type StartContext } from "../src/runtime/adapter.js";
import { renderPriorContext } from "../src/runtime/context.js";
import { FakeRuntime, type FakeStep } from "../src/runtime/fake.js";
import { isRedactedContent, KNOWN_PLACEHOLDER, knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * #423: a document tool call whose document shows a registered value written with character references (Markdown: with
 * backslashes too) is refused, and its text is in nothing the app keeps or sends — whichever comes first, the record of
 * the call or the call itself. Every value here is made up for the test.
 */
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});
const LOCAL = { host: "localhost:3000" };
const WRITE = { ...LOCAL, origin: "http://localhost:3000", [CSRF_HEADER]: "1" };

const secret = `Synth&Run_9<x>-${crypto.randomUUID().slice(0, 8)}`;
const refs = (s: string) => s.replace(/[^A-Za-z0-9]/g, (c) => `&#${c.charCodeAt(0)};`);
const slashes = (s: string) => s.replace(/[^A-Za-z0-9]/g, "\\$&");
const svg = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg"><text>${body}</text></svg>`;

/** A runtime whose calls are run before their start is told (Codex tells it through a queue). */
class CallsFirst extends FakeRuntime {
  private late(s: RuntimeSession): RuntimeSession {
    const turn = s.turn.bind(s);
    s.turn = (input) => {
      const t = turn(input);
      const events = (async function* () {
        const held = [];
        for await (const e of t.events) {
          if (e.type === "tool_start") held.push(e);
          else {
            yield* held.splice(0);
            yield e;
          }
        }
        yield* held;
      })();
      return Object.assign(Object.create(t) as typeof t, { events });
    };
    return s;
  }
  override async start(ctx: StartContext) {
    return this.late(await super.start(ctx));
  }
}

async function world(callsFirst = false) {
  let steps: FakeStep[] = [];
  const opts = { runTools: true, canResume: false, script: () => steps };
  const runtime = callsFirst ? new CallsFirst(opts) : new FakeRuntime(opts);
  const runtimes = new RuntimeRegistry();
  runtimes.register(runtime);
  const db = createTestDb();
  let logged = "";
  const logStream = new Writable({
    write(chunk, _enc, cb) {
      logged += String(chunk);
      cb();
    },
  });
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    runtimes,
    logStream,
    runs: { flushMs: 0 },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  knownSecrets.add(secret);
  closers.push(async () => knownSecrets.remove(secret));
  const cookie = f.cookies.owner;
  const get = async (url: string, who = cookie) =>
    (await app.inject({ url, headers: { ...LOCAL, cookie: who } })).body;
  const post = (url: string, payload: object) =>
    app.inject({ method: "POST", url, headers: { ...WRITE, cookie }, payload });
  const stream = async (url: string, who = cookie) =>
    (await fetch(base + url, { headers: { ...LOCAL, cookie: who } })).text();
  const c = app.conversations!.create(f.users.owner.id);
  /** One turn: its steps, watched live (the owner), then its answer. */
  const turn = async (now: FakeStep[]) => {
    steps = [{ delayMs: 60 }, ...now];
    const r = await post(`/api/conversations/${c.id}/messages`, { text: "문서" });
    expect(r.statusCode).toBe(201);
    const { run } = r.json<{ run: Run }>();
    const live = await stream(`/api/runs/${run.id}/events`);
    expect(live).toContain("event: ");
    const { items } = JSON.parse(await get(`/api/conversations/${c.id}/messages`)) as { items: Message[] };
    const parts = items.at(-1)!.parts;
    const of = <T extends MessagePart["type"]>(type: T) =>
      parts.find((p): p is Extract<MessagePart, { type: T }> => p.type === type)!;
    return { run, live, parts, call: of("tool_call"), result: of("tool_result") };
  };
  /** The columns of the whole database that hold one of `texts`. */
  const held = (...texts: string[]) => {
    const sql = db.$client;
    const hits: string[] = [];
    for (const { name } of sql.prepare("select name from sqlite_master where type = 'table'").all() as {
      name: string;
    }[])
      for (const row of sql.prepare(`select * from "${name}"`).all() as Record<string, unknown>[])
        for (const [k, v] of Object.entries(row)) {
          const text = Buffer.isBuffer(v) ? v.toString("latin1") : typeof v === "string" ? v : "";
          if (texts.some((t) => text.includes(t) || text.includes(JSON.stringify(t).slice(1, -1))))
            hits.push(`${name}.${k}`);
        }
    return hits;
  };
  return { app, db, f, c, turn, held, get, post, stream, runtime, logs: () => logged };
}

describe.each([
  ["the record first", false],
  ["the call first", true],
])("a document that shows a known value, %s (#423)", (_order, callsFirst) => {
  it("is refused, made or changed, and kept nowhere", async () => {
    const w = await world(callsFirst);
    const artifacts = w.app.artifacts!;
    const made = await w.turn([
      { call: "artifact_create", input: { kind: "html", title: "처음", content: "<p>하나 &amp; 둘</p>" } },
    ]);
    const { artifactId } = made.result.output as { artifactId: string };
    const note = await w.turn([
      { call: "artifact_create", input: { kind: "markdown", title: "쪽지", content: "하나 \\& 둘" } },
    ]);
    const noteId = (note.result.output as { artifactId: string }).artifactId;

    const at = refs(secret);
    const cases: [string, Record<string, unknown>][] = [
      ["artifact_create", { kind: "html", title: "글", content: `<p>키 ${at}</p>` }],
      ["artifact_create", { kind: "html", title: "속성", content: `<a title="${at}">키</a>` }],
      ["artifact_create", { kind: "svg", title: "그림", content: svg(at) }],
      ["artifact_create", { kind: "markdown", title: "표", content: `| 키 |\n|---|\n| ${at} |` }],
      ["artifact_create", { kind: "markdown", title: "역슬래시", content: `키 ${slashes(secret)}` }],
      ["artifact_update", { artifactId, title: "고침", content: `<p>${at}</p>` }],
      ["artifact_update", { artifactId: noteId, content: `키 ${slashes(secret)}` }],
    ];
    const texts = [at, slashes(secret), secret];
    const clean = (where: string, text: string) => {
      for (const t of [...texts, ...texts.map((x) => JSON.stringify(x).slice(1, -1))])
        expect(text.includes(t), where).toBe(false);
    };
    const runs: Run[] = [];
    for (const [call, input] of cases) {
      const r = await w.turn([{ call, input }, { text: "못 했어요" }]);
      runs.push(r.run);
      const where = `${call} ${JSON.stringify(input).slice(0, 60)}`;
      expect(r.result, where).toMatchObject({ isError: true, output: { error: "artifact_redacted" } });
      expect((r.result.output as { hint: string }).hint, where).toContain("Not saved");
      // The record keeps the call, all of it but the text.
      expect(r.call.input, where).toEqual({ ...input, content: KNOWN_PLACEHOLDER });
      expect(r.parts.some((p) => p.type === "artifact_ref")).toBe(false);
      clean(`${where} live`, r.live);
      clean(`${where} replay`, await w.stream(`/api/runs/${r.run.id}/events`));
    }
    // No new row, and what was there is as it was.
    expect(artifacts.list(w.c.id)).toHaveLength(2);
    for (const id of [artifactId, noteId]) expect(artifacts.get(id)!.latestVersion).toBe(1);
    expect(artifacts.version(artifactId, 1)!.content).toBe("<p>하나 &amp; 둘</p>");
    expect(w.held(...texts)).toEqual([]);

    // Shared: the page and the run's events as the other person gets them.
    const share = await w.post(`/api/conversations/${w.c.id}/shares`, {
      target: { audience: "users", userIds: [w.f.users.shared.id] },
      mode: "live",
    });
    expect(share.statusCode).toBe(201);
    const { id } = share.json<{ id: string }>();
    const view = await w.get(`/api/shares/${id}/view`, w.f.cookies.shared);
    expect(view).toContain("못 했어요");
    clean("shared view", view);
    for (const run of runs) {
      const events = await w.stream(`/api/runs/${run.id}/events`, w.f.cookies.shared);
      expect(events).toContain("못 했어요");
      clean("shared events", events);
    }

    // The next turn's start context, made from the app's own record (the runtime cannot resume a session).
    await w.turn([{ text: "네" }]);
    const ctx = w.runtime.contexts.at(-1)!;
    expect(JSON.stringify(ctx.history)).toContain(KNOWN_PLACEHOLDER);
    clean("next turn", JSON.stringify(ctx) + renderPriorContext(ctx));
    clean("logs", w.logs());
  });
});

describe("other calls of the document tools (#423)", () => {
  it("are saved and recorded as given, byte for byte", async () => {
    const w = await world();
    const at = refs(secret);
    const cases: Record<string, unknown>[] = [
      { kind: "html", content: `<p>${refs(secret.slice(0, -1))} 끝 &copy; &lt;b&gt;</p>` },
      { kind: "html", content: `<script>const a = "${at}";</script><!-- ${at} -->` },
      { kind: "svg", content: svg(`<![CDATA[${at}]]>`) },
      { kind: "markdown", content: `\`${at}\`\n\n\`\`\`\n${at}\n\`\`\`\n\n1 \\* 2 &amp; 3` },
      { kind: "code", language: "html", content: `<p>${at}</p>` },
      { kind: "table", table: { columns: ["키"], rows: [[at]] } },
    ];
    for (const body of cases) {
      const input = { title: "문서", ...body };
      const r = await w.turn([{ call: "artifact_create", input }]);
      const where = JSON.stringify(body).slice(0, 60);
      expect(r.result.isError, where).toBeFalsy();
      expect(r.call.input, where).toEqual(input);
      const { artifactId } = r.result.output as { artifactId: string };
      expect(w.app.artifacts!.version(artifactId, 1)!.content, where).toBe(
        body.content ?? JSON.stringify(body.table),
      );
    }
    // A value written as it is: masked and saved, as before.
    const plain = `Synth_plain-${crypto.randomUUID().slice(0, 8)}`;
    knownSecrets.add(plain);
    closers.push(async () => knownSecrets.remove(plain));
    const masked = await w.turn([
      { call: "artifact_create", input: { kind: "html", title: "값", content: `<p>${plain} &amp; 글</p>` } },
    ]);
    const saved = (masked.result.output as { artifactId: string }).artifactId;
    expect(w.app.artifacts!.version(saved, 1)!.content).toBe(`<p>${KNOWN_PLACEHOLDER} &amp; 글</p>`);
    expect(masked.call.input).toMatchObject({ content: `<p>${KNOWN_PLACEHOLDER} &amp; 글</p>` });

    // A document of another conversation is not found, as before: its kind is not looked at.
    const mom = w.f.users.shared.id;
    const other = w.app.conversations!.create(mom);
    const theirs = w.app.artifacts!.create(
      { userId: mom, conversationId: other.id, runId: "none" },
      { kind: "html", title: "남의 것", content: "<p>글</p>" },
    ).artifact;
    const input = { artifactId: theirs.id, content: `<p>${at}</p>` };
    const r = await w.turn([{ call: "artifact_update", input }]);
    expect(r.result).toMatchObject({ isError: true, output: { error: "artifact_not_found" } });
    expect(r.call.input).toEqual(input);
  });

  it("what a report writes is kept in its row and given to nobody; no revert or copy makes it readable", async () => {
    const w = await world();
    const scope = { userId: w.f.users.owner.id, conversationId: w.c.id, runId: "research:x" };
    const content = `# 보고서\n\n${refs(secret)}`;
    const store = w.app.artifacts!;
    const { artifact } = store.create(scope, { kind: "markdown", title: "보고서", content });
    store.update(scope, artifact.id, { content: "둘째" });
    // Kept as written (#423, stored documents: artifact-stored-shown.test.ts).
    expect(store.readFor(scope, artifact.id, 1)).toMatchObject({ version: { content }, shows: true });
    const given = store.version(artifact.id, 1)!;
    expect(isRedactedContent(given.content)).toBe(true);
    expect(() => store.revert(artifact.id, 1)).toThrow("artifact_redacted");
    expect(store.get(artifact.id)!.latestVersion).toBe(2);
    // A fork's copy — of what is given: into another conversation of the same person.
    const to = { userId: scope.userId, conversationId: w.app.conversations!.create(scope.userId).id };
    const copy = store.copyInto(to, artifact, [{ title: "보고서", language: null, content: given.content }]);
    knownSecrets.remove(secret);
    expect(store.version(artifact.id, 1)!.content).toBe(content);
    expect(isRedactedContent(store.version(copy.id, 1)!.content)).toBe(true);
  });
});
