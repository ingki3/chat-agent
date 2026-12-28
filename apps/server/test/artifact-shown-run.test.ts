import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARTIFACT_LIMITS,
  CSRF_HEADER,
  redactSecrets,
  type Message,
  type MessagePart,
  type Run,
} from "@agentlee/shared";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { RuntimeRegistry, type RuntimeSession, type StartContext } from "../src/runtime/adapter.js";
import { renderPriorContext } from "../src/runtime/context.js";
import { FakeRuntime, releaseGate, type FakeStep } from "../src/runtime/fake.js";
import { OUR_TOOL_PREFIX } from "../src/runtime/lockdown.js";
import { isRedactedContent, KNOWN_PLACEHOLDER, knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";
import { CALL_TOO_LARGE } from "./helpers/too-large.js";

/**
 * #423: a document tool call whose document shows a registered value written with character references (Markdown: with
 * backslashes too) is refused, and its text is in nothing the app keeps or sends — whichever comes first, the record of
 * the call or the call itself. #533, #543: a call that makes or changes a document is recorded and sent without the
 * text whatever it is refused for. #545: what reading a document answers is recorded and sent without the text, which
 * the model gets. Every value here is made up for the test.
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
  const watch = (url: string, who = cookie) => fetch(base + url, { headers: { ...LOCAL, cookie: who } });
  const stream = async (url: string, who = cookie) => (await watch(url, who)).text();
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
  const script = (now: FakeStep[]) => void (steps = now);
  return { app, db, f, c, turn, script, held, get, post, watch, stream, runtime, logs: () => logged };
}

const at = refs(secret);
const id8 = crypto.randomUUID().slice(0, 8);
const [one, two] = [`Synth|Run_9|x-${id8}`, `Synth Run 9 x-${id8}`];
const [oneAt, twoAt] = [one.replaceAll("|", "\\|"), two.replace(" ", "\n")];
const [oneDoc, twoDoc] = [`| 가 |\n|---|\n| \`${oneAt}\` |`, `글 \`${twoAt} 끝\``];
type Call = [tool: string, input: Record<string, unknown>];
/** By the value: the ways it is written, and the calls whose document shows it (a page and a note to change). */
const SHOWING: [
  name: string,
  value: string,
  written: string[],
  calls: (page: string, note: string) => Call[],
][] = [
  [
    "as in #423",
    secret,
    [at, slashes(secret)],
    (artifactId, noteId) => [
      ["artifact_create", { kind: "html", title: "글", content: `<p>키 ${at}</p>` }],
      ["artifact_create", { kind: "html", title: "속성", content: `<a title="${at}">키</a>` }],
      ["artifact_create", { kind: "svg", title: "그림", content: svg(at) }],
      ["artifact_create", { kind: "markdown", title: "표", content: `| 키 |\n|---|\n| ${at} |` }],
      ["artifact_create", { kind: "markdown", title: "역슬래시", content: `키 ${slashes(secret)}` }],
      ["artifact_update", { artifactId, title: "고침", content: `<p>${at}</p>` }],
      ["artifact_update", { artifactId: noteId, content: `키 ${slashes(secret)}` }],
    ],
  ],
  ...(
    [
      ["case 1", one, oneAt, oneDoc],
      ["case 2", two, twoAt, twoDoc],
    ] as const
  ).map(([name, value, written, content]): (typeof SHOWING)[number] => [
    name,
    value,
    [written],
    (_page, artifactId) => [
      ["artifact_create", { kind: "markdown", title: "글", content }],
      ["artifact_create", { kind: "html", title: "발표", slides: ["# 하나", content] }],
      ["artifact_update", { artifactId, content }],
    ],
  ]),
];

describe.each([
  ["the record first", false],
  ["the call first", true],
])("a document that shows a known value, %s (#423, #602)", (_order, callsFirst) => {
  it.each(SHOWING)(
    "is refused, made or changed, and kept nowhere: %s",
    async (_name, value, written, calls) => {
      const w = await world(callsFirst);
      knownSecrets.add(value);
      closers.push(async () => knownSecrets.remove(value));
      const artifacts = w.app.artifacts!;
      const made = await w.turn([
        { call: "artifact_create", input: { kind: "html", title: "처음", content: "<p>하나 &amp; 둘</p>" } },
      ]);
      const { artifactId } = made.result.output as { artifactId: string };
      const note = await w.turn([
        { call: "artifact_create", input: { kind: "markdown", title: "쪽지", content: "하나 \\& 둘" } },
      ]);
      const noteId = (note.result.output as { artifactId: string }).artifactId;

      const cases = calls(artifactId, noteId);
      const texts = [...written, value];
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
        expect(r.call.input, where).toEqual({
          ...input,
          ...("content" in input ? { content: KNOWN_PLACEHOLDER } : {}),
          ...("slides" in input ? { slides: [KNOWN_PLACEHOLDER] } : {}),
        });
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
    },
  );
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

    // A document of another conversation is not found, as before: its kind is not looked at, and every one is judged.
    const mom = w.f.users.shared.id;
    const other = w.app.conversations!.create(mom);
    const theirs = w.app.artifacts!.create(
      { userId: mom, conversationId: other.id, runId: "none" },
      { kind: "html", title: "남의 것", content: "<p>글</p>" },
    ).artifact;
    const input = { artifactId: theirs.id, content: `<p>${at}</p>` };
    const r = await w.turn([{ call: "artifact_update", input }]);
    expect(r.result).toMatchObject({ isError: true, output: { error: "artifact_not_found" } });
    expect(r.call.input).toEqual({ ...input, content: KNOWN_PLACEHOLDER });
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

type Refused = [why: string, input: Record<string, unknown>, error: RegExp];
const page = `<p>${at}</p>`;
const max = ARTIFACT_LIMITS.contentBytes;
const fill = (text: string, n: number) => text.repeat(Math.ceil(n / text.length));
const html = fill("<p>text &amp; more</p>\n", max);
const slide = (body: string) => `${at} ${body}`.slice(0, ARTIFACT_LIMITS.slideChars);
const deck = Array<string>(70).fill(slide(fill("text ", ARTIFACT_LIMITS.slideChars)));
const forItsForm: Refused[] = [
  ["no such kind", { kind: "HTML", content: page }, /-32602.* at kind$/],
  ["no kind", { content: `키 ${slashes(secret)}` }, /-32602.* at kind$/],
  ["no kind, svg", { content: svg(at) }, /-32602.* at kind$/],
  ["a kind without text", { kind: "chart", content: page }, /^artifact_bad_input$/],
  [
    "a table with text",
    { kind: "table", table: { columns: ["가"], rows: [["나"]] }, content: page },
    /^artifact_bad_input$/,
  ],
  ["a title", { kind: "html", title: "", content: page }, /-32602.* at title/s],
  ["a list for a text", { kind: "html", content: [page] }, /-32602.* at content$/],
  ["an object for a text", { kind: "markdown", content: { a: [{ b: at }] } }, /-32602.* at content$/],
  ["a key for a text", { kind: "html", content: { [page]: 1 } }, /-32602.* at content$/],
  ["one text for the slides", { kind: "html", slides: `# 표지 ${at}` }, /-32602.* at slides$/],
  ["objects for the slides", { kind: "html", slides: [{ text: at }] }, /-32602.* at slides\[0\]$/],
  ["slides and text", { kind: "markdown", slides: ["# 표지"], content: `글 ${at}` }, /^artifact_redacted$/],
];
const forItsLength: Refused[] = [
  [
    "over the characters, at its start",
    // Few marks: read by the Markdown reader, half a megabyte of them came near the time limit in CI.
    { kind: "markdown", content: `${at}\n\n${fill(`${"text ".repeat(200)}\\* more\n\n`, max)}` },
    /-32602.* at content$/,
  ],
  ["over the characters, at its end", { kind: "html", content: html + page }, /-32602.* at content$/],
  ["over the characters, svg", { kind: "svg", content: svg(html + at) }, /-32602.* at content$/],
  [
    "over the bytes only",
    { kind: "html", content: `${page}${fill("<p>가나다라마바사 &amp;</p>", 200_000)}${page}` },
    /^artifact_redacted$/,
  ],
  ["too many slides, over the characters", { kind: "html", slides: deck }, /-32602.* at slides$/],
  [
    "a call too long to send",
    { kind: "html", content: fill("<p>가나다라 &amp;</p>", 2 * max) + page },
    /^too_large$/,
  ],
];

/** A refused call, its answer (`error`), and its input as it is recorded and sent — live and again — to both people. */
async function refused(
  w: Awaited<ReturnType<typeof world>>,
  tool: string,
  input: Record<string, unknown>,
  error: RegExp,
) {
  const share = await w.post(`/api/conversations/${w.c.id}/shares`, {
    target: { audience: "users", userIds: [w.f.users.shared.id] },
    mode: "live",
  });
  expect(share.statusCode).toBe(201);
  const texts = [at, slashes(secret), secret];
  // Both watch from before the call: what is sent live.
  const gate = `533-${crypto.randomUUID()}`;
  w.script([{ gate }, { call: tool, input }, { text: "못 했어요" }]);
  const r = await w.post(`/api/conversations/${w.c.id}/messages`, { text: "문서" });
  expect(r.statusCode).toBe(201);
  const { run } = r.json<{ run: Run }>();
  const url = `/api/runs/${run.id}/events`;
  const people = [w.f.cookies.owner, w.f.cookies.shared];
  const live = await Promise.all(people.map((who) => w.watch(url, who)));
  expect(w.app.runs!.get(run.id)!.endedAt).toBeNull();
  releaseGate(gate);
  const sent = [
    ...(await Promise.all(live.map((x) => x.text()))),
    ...(await Promise.all(people.map((who) => w.stream(url, who)))),
  ];
  const { items } = JSON.parse(await w.get(`/api/conversations/${w.c.id}/messages`)) as {
    items: Message[];
  };
  const { parts } = items.at(-1)!;
  const result = parts.find((p) => p.type === "tool_result")!;
  expect(result.isError).toBe(true);
  expect((result.output as { error: string }).error).toMatch(error);
  // A call over 1 MB: the hint too, whole (#569 C6).
  if (error.test(CALL_TOO_LARGE.error)) expect(result.output).toEqual(CALL_TOO_LARGE);
  const recorded = {
    ...input,
    ...("content" in input ? { content: KNOWN_PLACEHOLDER } : {}),
    ...("slides" in input ? { slides: [KNOWN_PLACEHOLDER] } : {}),
  };
  // Their starts: no failure prints a long text.
  const start = (x: unknown) => JSON.stringify(x).slice(0, 500);
  expect(start(parts.find((p) => p.type === "tool_call")!.input)).toBe(start(recorded));
  for (const text of sent) {
    const line = text.split("\n").find((l) => l.startsWith("data: ") && l.includes('"tool_start"'))!;
    expect(start((JSON.parse(line.slice(6)) as { input: unknown }).input)).toBe(start(recorded));
    for (const t of [...texts, ...texts.map((x) => JSON.stringify(x).slice(1, -1))])
      expect(text.includes(t)).toBe(false);
  }
  expect(w.held(...texts)).toEqual([]);
}

describe.each([
  ["the record first", false],
  ["the call first", true],
])("a call that makes a document, whatever it is refused for, %s (#533)", (_order, callsFirst) => {
  // One test each: together they came near the time limit in CI.
  it.each([
    ...forItsForm.map((x) => ["its form", ...x] as const),
    ...forItsLength.map((x) => ["its length", ...x] as const),
  ])(
    "is recorded and sent, live and again, without the text, its answer as before: %s — %s",
    async (_what, _why, given, error) => {
      const w = await world(callsFirst);
      await refused(w, "artifact_create", { title: "글", ...given }, error);
      expect(w.app.artifacts!.list(w.c.id)).toEqual([]);
    },
  );
});

/** The documents a refused change names. */
const named = (w: Awaited<ReturnType<typeof world>>) => {
  const store = w.app.artifacts!;
  const make = (userId: string, conversationId: string, kind: "html" | "code") =>
    store.create({ userId, conversationId, runId: "made" }, { kind, title: "글", content: "글" }).artifact.id;
  const { owner, stranger } = w.f.users;
  const other = (userId: string) => w.app.conversations!.create(userId).id;
  const scope = { userId: owner.id, conversationId: w.c.id, runId: "made" };
  const table = { columns: ["가"], rows: [["나"]] };
  return {
    own: make(owner.id, w.c.id, "html"),
    table: store.create(scope, { kind: "table", title: "표", table }).artifact.id,
    theirs: make(stranger.id, other(stranger.id), "code"),
    elsewhere: make(owner.id, other(owner.id), "code"),
    none: "none-1",
  };
};
type Named = keyof ReturnType<typeof named>;

describe.each([
  ["the record first", false],
  ["the call first", true],
])("a call that changes a document, whatever it is refused for, %s (#543)", (_order, callsFirst) => {
  it.each<[why: string, of: Named | undefined, given: Record<string, unknown>, error: RegExp]>([
    ["no such document", "none", { content: page }, /^artifact_not_found$/],
    ["another person's", "theirs", { content: page }, /^artifact_not_found$/],
    ["another conversation's", "elsewhere", { content: page }, /^artifact_not_found$/],
    ["no document named", undefined, { content: page }, /-32602.* at artifactId$/],
    ["a list for a text", "own", { content: [page] }, /-32602.* at content$/],
    ["a key for a text", "own", { content: { [page]: 1 } }, /-32602.* at content$/],
    ["one text for the slides", "own", { slides: `# 표지 ${at}` }, /-32602.* at slides$/],
    ["objects for the slides", "own", { slides: [{ text: at }] }, /-32602.* at slides\[0\]$/],
    ["a table with text", "table", { content: page }, /^artifact_bad_input$/],
    ["a kind given", "own", { kind: "code", content: page }, /-32602/],
    ["over the characters", "own", { content: html + page }, /-32602.* at content$/],
    ["too many slides, over the characters", "own", { slides: deck }, /-32602.* at slides$/],
    ["slides and text", "own", { slides: ["# 표지"], content: page }, /^artifact_redacted$/],
  ])(
    "is recorded and sent, live and again, without the text, its answer as before: %s",
    async (_why, of, given, error) => {
      const w = await world(callsFirst);
      const ids = named(w);
      await refused(w, "artifact_update", { ...(of ? { artifactId: ids[of] } : {}), ...given }, error);
      for (const id of [ids.own, ids.table, ids.theirs, ids.elsewhere])
        expect(w.app.artifacts!.get(id)!.latestVersion).toBe(1);
    },
  );
});

describe("other calls while a value is known (#533)", () => {
  it("another tool's input and what a tool answers are recorded and read as before (#545)", async () => {
    const w = await world();
    const body = { kind: "html", title: "글", content: `<p>${refs(secret)}</p>`, slides: [refs(secret)] };
    const tools = [
      "artifact_read",
      "artifact_created",
      "artifact_read_2",
      "doc_create",
      "mcp__other__artifact_create",
      "mcp__other__artifact_read",
      `x${OUR_TOOL_PREFIX}artifact_read`,
    ];
    const { parts } = await w.turn(tools.map((tool) => ({ tool, ms: 0, input: body, output: body })));
    // Of a document read, all but its text.
    const answer = (tool: string) => (tool === "artifact_read" ? { kind: "html", title: "글" } : body);
    const json = (type: string, of: (p: MessagePart) => unknown) =>
      parts.flatMap((p) => (p.type === type ? [JSON.stringify(of(p))] : []));
    expect(json("tool_call", (p) => (p as { input?: unknown }).input)).toEqual(
      tools.map(() => JSON.stringify(body)),
    );
    expect(json("tool_result", (p) => (p as { output?: unknown }).output)).toEqual(
      tools.map((tool) => JSON.stringify(answer(tool))),
    );
  });
});

/** The answers the runtime is given from now on, as they are: what the model has. */
function told(runtime: FakeRuntime): unknown[] {
  const outputs: unknown[] = [];
  const start = runtime.start.bind(runtime);
  runtime.start = async (ctx) => {
    const s = await start(ctx);
    const turn = s.turn.bind(s);
    s.turn = (input) => {
      const t = turn(input);
      const events = (async function* () {
        for await (const e of t.events) {
          if (e.type === "tool_end") outputs.push(e.output);
          yield e;
        }
      })();
      return Object.assign(Object.create(t) as typeof t, { events });
    };
    return s;
  };
  return outputs;
}

/** One turn that reads a document (`kind`, `title`) by each of `inputs`: the answers as recorded, and as given to the model. */
async function readings(callsFirst: boolean, kind: "html" | "code", title: string, inputs: object[]) {
  const w = await world(callsFirst);
  const given = told(w.runtime);
  const scope = { userId: w.f.users.owner.id, conversationId: w.c.id, runId: "made" };
  const of = { kind, title, content: page, ...(kind === "code" ? { language: "html" } : {}) };
  const artifactId = w.app.artifacts!.create(scope, of).artifact.id;
  const { parts } = await w.turn(
    inputs.map((input) => ({ call: "artifact_read", input: { artifactId, ...input } })),
  );
  const results = parts.flatMap((p) => (p.type === "tool_result" ? [p] : []));
  expect(results).toHaveLength(inputs.length);
  expect(given).toHaveLength(inputs.length);
  return { artifactId, results, given: given as Record<string, unknown>[] };
}

describe.each([
  ["the record first", false],
  ["the call first", true],
])("what reading a document answers, %s (#545)", (_order, callsFirst) => {
  it.each([
    ["a page", "html", "글", { hint: expect.any(String) as string }],
    ["code", "code", "코드", { language: "html" }],
    ["a title with a value", "html", `제목 ${secret}`, {}],
  ] as const)(
    "is recorded as the model has it, field by field, but for the text: %s",
    async (_what, kind, title, more) => {
      const { artifactId, results, given } = await readings(callsFirst, kind, title, [{}]);
      const { content, ...rest } = given[0]!;
      expect(content).toContain(page);
      expect(results[0]!.isError).toBeFalsy();
      expect(JSON.stringify(results[0]!.output)).toBe(JSON.stringify(rest));
      expect(rest).toMatchObject({ artifactId, kind, version: 1, chars: page.length, ...more });
      expect(rest.title).toContain(title.replace(secret, KNOWN_PLACEHOLDER));
    },
  );

  it("is recorded whole where it is a refusal", async () => {
    const { results, given } = await readings(callsFirst, "html", "글", [
      { artifactId: "none-1" },
      { version: 9 },
      { version: 0 },
    ]);
    expect(results.map((r) => r.isError)).toEqual([true, true, true]);
    expect(JSON.stringify(results.map((r) => r.output))).toBe(JSON.stringify(given));
    expect(given[0]).toMatchObject({ error: "artifact_not_found" });
  });
});

describe("what reading a document answers, in whatever form it comes (#545)", () => {
  it.each(["artifact_read", `${OUR_TOOL_PREFIX}artifact_read`])(
    "is recorded without the text, its failure kept: %s",
    async (tool) => {
      const w = await world();
      const doc = { artifactId: "a", kind: "html", version: 1, content: page, extra: page, title: "가" };
      const refusal = { error: "artifact_not_found", hint: "가" };
      const forms: [output: unknown, recorded: unknown, isError?: true][] = [
        [doc, { artifactId: "a", kind: "html", version: 1, title: "가" }],
        [JSON.stringify(doc), null],
        [JSON.stringify(doc).slice(0, -9), null],
        [[{ type: "text", text: page }], null],
        [{ content: [{ type: "text", text: page }], structuredContent: doc }, {}],
        [`failed ${page}`, null, true],
        [{ ...refusal, content: page }, refusal, true],
        [undefined, null],
        ["", null],
      ];
      const { live, parts } = await w.turn(
        forms.map(([output, , isError]) => ({ tool, ms: 0, output, ...(isError ? { isError } : {}) })),
      );
      const results = parts.flatMap((p) => (p.type === "tool_result" ? [[p.output, p.isError]] : []));
      expect(results).toEqual(forms.map(([, recorded, isError]) => [recorded, isError]));
      expect(live.match(/"tool_end"/g)).toHaveLength(forms.length);
      expect(live).not.toContain("&#");
      expect(w.held(at)).toEqual([]);
    },
  );

  it("is a call's one answer: another by the same id has no call of its own, recorded and read", async () => {
    const w = await world();
    const start = w.runtime.start.bind(w.runtime);
    w.runtime.start = async (ctx) => {
      const s = await start(ctx);
      const turn = s.turn.bind(s);
      s.turn = (input) => {
        const t = turn(input);
        const events = (async function* () {
          for await (const e of t.events) {
            yield e;
            if (e.type === "tool_end") yield { ...e, output: { count: 2 } };
          }
        })();
        return Object.assign(Object.create(t) as typeof t, { events });
      };
      return s;
    };
    const { run, live, parts } = await w.turn([{ tool: "doc_read", ms: 0, output: { count: 1 } }]);
    expect(parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []))).toEqual([{ count: 1 }, null]);
    const replay = w.app.runs!.eventsAfter(run.id, 0).map((e) => e.data);
    expect(replay.flatMap((e) => (e.type === "tool_end" ? [e.output] : []))).toEqual([{ count: 1 }, null]);
    expect(live.match(/"tool_end"/g)).toHaveLength(2);
    expect(live).not.toContain('"count":2');
    expect(w.held('{"count":2}')).toEqual([]);
  });

  it("has its title masked as any tool's answer has", async () => {
    const w = await world();
    const title = `키 ${secret} api_key=synthetic0123456789`;
    const output = { title, version: 1 };
    const { parts } = await w.turn(["artifact_read", "doc_read"].map((tool) => ({ tool, ms: 0, output })));
    const [read, other] = parts.flatMap((p) => (p.type === "tool_result" ? [p.output] : []));
    expect(read).toEqual(other);
    expect(read).toEqual(redactSecrets({ title: title.replace(secret, KNOWN_PLACEHOLDER), version: 1 }));
  });
});
