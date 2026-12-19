import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ArtifactRefPart,
  CitationNotePart,
  CitationRefPart,
  CSRF_HEADER,
  DividerPart,
  FileRefPart,
  FinanceNotePart,
  isPlaceMapUrl,
  Message,
  PLACE_SOURCE_LABEL,
  placeMapUrl,
  placePins,
  publicParts,
  ReasoningPart,
  REDACTED,
  SKILL_REDACTED,
  ResearchPart,
  SharedView,
  StreamEvent,
  TablePart,
  TextPart,
  ToolCallPart,
  ToolResultPart,
  type MessagePart,
  type Run,
} from "@agentlee/shared";
import { MAP_PLACES_SKILL, placeListOf, SELFTEST_SKILL, type BundledSkill } from "@agentlee/mcp-tools/skills";
import { Writable } from "node:stream";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createTestDb } from "../src/db/client.js";
import { PLACES_HIDDEN, sandboxedSkillRunner, type SkillRunner } from "../src/mcp/service.js";
import type { RunIsolatedOptions, RunResult } from "../src/isolation/sandbox.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { FakeRuntime, defaultScript, type FakeScript } from "../src/runtime/fake.js";
import { fixturePlaceOutput, fixturePlacesSkill } from "../src/runtime/fake-places.js";
import { knownSecrets } from "../src/secrets/known.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * #362 under the run manager: a place search's list becomes one `table` part of the answer — at the tool's end and
 * never twice (C1·C16), the same in a share and a fork and readable by a build from before (C5), none for a failure
 * (C7), cleaned values only (C9), masked like any other part (C15). FakeRuntime `/places` makes the real MCP call; the
 * place search is the scripted one (fake-places.ts) — no python, no key, no network.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
const closers: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

const fake = (script: FakeScript = defaultScript) => {
  const r = new RuntimeRegistry();
  r.register(new FakeRuntime({ script, runTools: true }));
  return r;
};

async function start(o: { run?: SkillRunner; script?: FakeScript; rescrubDelayMs?: number } = {}) {
  const places = fixturePlacesSkill();
  const db = createTestDb();
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logger: false,
    runtimes: fake(o.script),
    runs: { flushMs: 0, interruptGraceMs: 200 },
    ...(o.rescrubDelayMs === undefined ? {} : { rescrub: { delayMs: o.rescrubDelayMs } }),
    mcp: {
      skills: [SELFTEST_SKILL, places.skill],
      fixtureSkills: { names: new Set([places.skill.name]), run: o.run ?? places.run },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  return { app, f, db };
}

const headers = (cookie: string) => ({
  host: "localhost:3000",
  cookie,
  origin: "http://localhost:3000",
  [CSRF_HEADER]: "1",
  "content-type": "application/json",
});

async function post(app: App, cookie: string, conversationId: string, text: string): Promise<Run> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/messages`,
    headers: headers(cookie),
    payload: { text },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { run: Run }).run;
}

async function waitRun(app: App, id: string) {
  for (let i = 0; i < 500; i++) {
    const r = app.runs!.get(id)!;
    if (r.endedAt !== null)
      return {
        run: r,
        parts: app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[],
        events: app.runs!.eventsAfter(id, -1).map((e) => e.data),
      };
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("run did not end");
}

async function ask(app: App, cookie: string, conversationId: string, text: string) {
  return waitRun(app, (await post(app, cookie, conversationId, text)).id);
}

const tables = (parts: readonly MessagePart[]) =>
  parts.filter((p): p is Extract<MessagePart, { type: "table" }> => p.type === "table");
const toolResult = (parts: readonly MessagePart[]) =>
  parts.find((p): p is Extract<MessagePart, { type: "tool_result" }> => p.type === "tool_result");

describe("a place search's list in the answer (#362)", () => {
  it("C1·C16 (a): one table part — the places by number, their pins and the server's links; the model got no pin", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 서울역 근처 카페");
    expect(a.run.status).toBe("done");
    const [list, ...more] = tables(a.parts);
    expect(more).toEqual([]);
    expect(list!.columns.map((col) => col.label)).toEqual(["번호", "이름", "분류", "주소"]);
    expect(list!.rows).toEqual([
      { n: 1, name: "합성 카페 역앞점", category: "카페,디저트", address: "서울특별시 중구 합성대로 1" },
      { n: 2, name: "합성 서점", category: "서점", address: "서울특별시 용산구 예시로 22" },
      { n: 3, name: "합성 빵집", category: "베이커리", address: "서울특별시 중구 합성동 3-3" },
    ]);
    expect(list!.source).toBe(PLACE_SOURCE_LABEL);
    expect(list!.asOf).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} KST$/);
    expect(list!.map!.places.map((p) => [p.lat, p.lng])).toEqual([
      [37.5547, 126.9707],
      [37.5512, 126.9688],
      [null, null],
    ]);
    expect(list!.map!.places.every((p) => isPlaceMapUrl(p.url))).toBe(true);
    expect(list!.map!.places[2]!.url).toBe(
      placeMapUrl({
        lat: null,
        lng: null,
        name: "합성 빵집",
        address: "서울특별시 중구 합성동 3-3",
        roadAddress: "",
      }),
    );
    // What the model was given: numbers, names, categories and addresses — no pin, no link.
    expect(JSON.stringify(toolResult(a.parts)!.output)).not.toMatch(/37\.55|126\.9|google/);
    // The provider's own links are in no part and no event: dropped where the result is checked.
    expect(JSON.stringify([a.parts, a.events])).not.toMatch(/provider-map-link|provider-home/);
    // Streamed once as it came, as the same part.
    const updates = a.events.filter(
      (e) =>
        (e as { type?: string }).type === "part_update" &&
        (e as { part?: MessagePart }).part?.type === "table",
    );
    expect(updates).toHaveLength(1);
    expect((updates[0] as { part: MessagePart }).part).toEqual(list);
  });

  it("C7: a failure and none found add no list; the model got the code or the empty result", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const failed = await ask(app, f.cookies.owner, c.id, "/places 실패 429");
    expect(tables(failed.parts)).toEqual([]);
    expect(toolResult(failed.parts)).toMatchObject({ isError: true });
    expect(JSON.stringify(toolResult(failed.parts)!.output)).toContain("place_quota");
    const none = await ask(app, f.cookies.owner, c.id, "/places 없는 장소");
    expect(tables(none.parts)).toEqual([]);
    expect(JSON.stringify(toolResult(none.parts)!.output)).toBe(JSON.stringify({ count: 0, places: [] }));
  });

  it("C9: odd values — cleaned and bounded, links from the cleaned values, nameless dropped, five at most", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 이상한 값");
    const [list] = tables(a.parts);
    expect(list!.rows).toHaveLength(5);
    expect(list!.rows[0]).toMatchObject({ n: 1, name: "합성 & 가게 이름", category: "음식점>한식" });
    // Outside Korea: no pin; its link searches for the name and address, not the provider's link.
    expect(list!.map!.places[0]).toMatchObject({ lat: null, lng: null });
    expect(new URL(list!.map!.places[0]!.url).searchParams.get("query")).toBe(
      "합성 & 가게 이름 서울특별시 중구 합성동 4-4",
    );
    const stored = JSON.stringify(a.parts);
    expect(stored).not.toMatch(/35\.6812|139\.7671|javascript|<b>|&amp;/);
    // Neither the control character (JSON writes it `\u0007`) nor the zero-width space is left.
    expect(stored).not.toContain("\\u0007");
    expect(stored).not.toContain(String.fromCodePoint(0x200b));
  });

  it("C5: the same list in a live share and a fork; a build from before reads the answer (the table, no map)", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 서울역 근처 카페");
    const [list] = tables(a.parts);
    const get = (cookie: string, url: string) =>
      app.inject({ method: "GET", url, headers: { host: "localhost:3000", cookie } });
    const share = await app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/shares`,
      headers: headers(f.cookies.owner),
      payload: { target: { audience: "users", userIds: [f.users.shared.id] }, mode: "live" },
    });
    expect(share.statusCode, share.body).toBe(201);
    const shareId = (share.json() as { id: string }).id;
    const view = await get(f.cookies.shared, `/api/shares/${shareId}/view`);
    expect(view.statusCode, view.body).toBe(200);
    const shared = (view.json() as { messages: { role: string; parts: MessagePart[] }[] }).messages;
    expect(tables(shared.filter((m) => m.role === "assistant").at(-1)!.parts)).toEqual([list]);
    const fork = await app.inject({
      method: "POST",
      url: `/api/shares/${shareId}/fork`,
      headers: headers(f.cookies.shared),
      payload: {},
    });
    expect(fork.statusCode, fork.body).toBe(201);
    const copyId = (fork.json() as { conversation: { id: string } }).conversation.id;
    const copy = await get(f.cookies.shared, `/api/conversations/${copyId}/messages`);
    const copied = (copy.json() as { items: { role: string; parts: MessagePart[] }[] }).items;
    expect(tables(copied.filter((m) => m.role === "assistant").at(-1)!.parts)).toEqual([list]);

    // A build from before #362: its table part has no `map` (zod drops an unknown field) — both reads parse.
    const BeforeTablePart = TablePart.omit({ map: true });
    const BeforeMessage = Message.extend({
      parts: z.array(
        z.discriminatedUnion("type", [
          TextPart,
          ToolCallPart,
          ToolResultPart,
          CitationRefPart,
          ArtifactRefPart,
          FileRefPart,
          BeforeTablePart,
          DividerPart,
          FinanceNotePart,
          CitationNotePart,
          ResearchPart,
          ReasoningPart,
        ]),
      ),
    });
    const BeforeSharedView = SharedView.extend({ messages: z.array(BeforeMessage) });
    const mine = await get(f.cookies.owner, `/api/conversations/${c.id}/messages`);
    const read = BeforeMessage.array().parse((mine.json() as { items: unknown }).items);
    const old = read.at(-1)!.parts.find((p) => p.type === "table")!;
    expect(old).not.toHaveProperty("map");
    expect(old).toMatchObject({ rows: list!.rows, source: PLACE_SOURCE_LABEL });
    expect(() => BeforeSharedView.parse(view.json())).not.toThrow();
  });

  it("C16 (b): a list recorded before a stop is in the answer after the grace period — once", async () => {
    const script: FakeScript = (input, memory) =>
      input.text.startsWith("/slow")
        ? [{ text: "찾는 중이에요. " }, { delayMs: 5000 }, { text: "끝." }]
        : defaultScript(input, memory);
    const { app, f } = await start({ script });
    const c = app.conversations!.create(f.users.owner.id);
    const run = await post(app, f.cookies.owner, c.id, "/slow");
    await new Promise((res) => setTimeout(res, 100));
    // A search whose result has not reached the run yet (its tool end never comes: the run is stopped).
    const found = placeListOf(fixturePlaceOutput("서울역 근처 카페"));
    if (found.kind !== "places") throw new Error(found.kind);
    app.mcp!.placeLists.record(run.id, { asOf: "2026-12-19 10:00 KST", places: found.places });
    const stop = await app.inject({
      method: "POST",
      url: `/api/runs/${run.id}/interrupt`,
      headers: headers(f.cookies.owner),
      payload: {},
    });
    expect(stop.statusCode, stop.body).toBe(200);
    const a = await waitRun(app, run.id);
    expect(a.run.status).toBe("interrupted");
    expect(tables(a.parts)).toHaveLength(1);
    // Its lists are gone with the run.
    expect(app.mcp!.placeLists.take(run.id)).toEqual([]);
  });
});

describe("masking (#362 C15): a known secret in a place's text, its link, its coordinates", () => {
  const SECRET = "synthPlaceSecret9Kq2Wx";
  const NUMBER = "126.9707123";
  const withSecret: SkillRunner = async (_s, input) => ({
    ok: true,
    output: {
      ok: true,
      places: [
        {
          name: `합성 가게 ${SECRET}`,
          category: "카페",
          address: "서울특별시 중구 합성동 1-1",
          roadAddress: "",
        },
        {
          name: "합성 서점",
          category: "서점",
          address: `서울특별시 ${SECRET} 2-2`,
          roadAddress: "",
          lat: 37.5512,
          lng: 126.9688,
        },
        {
          name: String(input.query),
          category: "",
          address: "주소 3",
          roadAddress: "",
          lat: 37.55,
          lng: Number(NUMBER),
        },
      ],
    },
  });
  afterEach(() => {
    knownSecrets.remove(SECRET);
    knownSecrets.remove(NUMBER);
  });

  it("stored and streamed: text cells masked, a masked link is no link, the table stays", async () => {
    knownSecrets.add(SECRET, { fresh: true });
    const { app, f } = await start({ run: withSecret });
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 가림");
    const [list] = tables(a.parts);
    expect(list).toBeDefined();
    expect(JSON.stringify(a.parts)).not.toContain(SECRET);
    expect(JSON.stringify(a.events)).not.toContain(SECRET);
    expect(list!.rows[0]!.name).toContain(REDACTED);
    expect(list!.rows[1]!.address).toContain(REDACTED);
    // The first place has no pin: its link searched for its (secret-bearing) name — masked, so no link.
    expect(isPlaceMapUrl(list!.map!.places[0]!.url)).toBe(false);
    // The second place's link is its coordinates: untouched.
    expect(isPlaceMapUrl(list!.map!.places[1]!.url)).toBe(true);
  });

  /** The answer's messages as the API answers them, read with the schema a page reads them with. */
  const readBack = async (app: App, cookie: string, conversationId: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/api/conversations/${conversationId}/messages`,
      headers: { host: "localhost:3000", cookie },
    });
    expect(res.statusCode).toBe(200);
    const items = z.object({ items: z.array(Message) }).parse(res.json()).items;
    return items.at(-1)!.parts;
  };
  /** The run's place-list update as a replay gives it, read with the stream's schema. */
  const replayedUpdate = (app: App, runId: string) => {
    const events = app.runs!.eventsAfter(runId, -1).map((e) => StreamEvent.parse(e.data));
    const updates = events.filter((e) => e.type === "part_update");
    expect(updates).toHaveLength(1);
    return updates[0]!;
  };

  it("C15 round 2: a coordinate's secret registered after the answer was stored — message and replay give the same [숨김] part before the rescrub", async () => {
    const { app, f } = await start({ run: withSecret, rescrubDelayMs: 600_000 });
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 나중");
    expect(tables(a.parts)).toHaveLength(1);
    // Registered now; the background rescrub has not run (it waits 10 minutes here).
    knownSecrets.add(NUMBER);
    const parts = await readBack(app, f.cookies.owner, c.id);
    expect(tables(parts)).toEqual([]);
    const at = parts.findIndex((p) => p.type === "text" && p.text === REDACTED);
    expect(at).toBeGreaterThan(-1);
    const update = replayedUpdate(app, a.run.id);
    expect(update).toMatchObject({ partIndex: at, part: { type: "text", text: REDACTED } });
    expect(JSON.stringify([parts, app.runs!.eventsAfter(a.run.id, -1)])).not.toContain(NUMBER);
  });

  it("C15 round 2: … and after the background rescrub — the stored message and the stored update hold that same part, nothing deleted", async () => {
    const { app, f, db } = await start({ run: withSecret, rescrubDelayMs: 0 });
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 나중");
    const eventsBefore = app.runs!.eventsAfter(a.run.id, -1).length;
    knownSecrets.add(NUMBER);
    await app.storedRescrub!.idle();
    // As stored now: the message's place is the [숨김] part, and the run still has its update — holding that part.
    const stored = app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[];
    expect(tables(stored)).toEqual([]);
    expect(JSON.stringify(stored)).not.toContain(NUMBER);
    const raw = db.$client
      .prepare("select data from run_events where run_id = ? order by seq")
      .all(a.run.id) as { data: string }[];
    expect(raw).toHaveLength(eventsBefore);
    expect(raw.map((r) => r.data).join("")).not.toContain(NUMBER);
    const storedUpdate = raw
      .map((r) => JSON.parse(r.data) as StreamEvent)
      .find((e) => e.type === "part_update");
    expect(storedUpdate).toMatchObject({ part: { type: "text", text: REDACTED } });
    // Read and replayed: the same part, where the message has it.
    const parts = await readBack(app, f.cookies.owner, c.id);
    const at = parts.findIndex((p) => p.type === "text" && p.text === REDACTED);
    expect(replayedUpdate(app, a.run.id)).toMatchObject({
      partIndex: at,
      part: { type: "text", text: REDACTED },
    });
  });

  it("read again after a later secret: masked the same way", async () => {
    const { app, f } = await start({ run: withSecret });
    const c = app.conversations!.create(f.users.owner.id);
    await ask(app, f.cookies.owner, c.id, "/places 가림");
    knownSecrets.add(SECRET, { fresh: true });
    const res = await app.inject({
      method: "GET",
      url: `/api/conversations/${c.id}/messages`,
      headers: { host: "localhost:3000", cookie: f.cookies.owner },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    const parts = (res.json() as { items: { role: string; parts: MessagePart[] }[] }).items.at(-1)!.parts;
    const [list] = tables(parts);
    expect(list!.rows[0]!.name).toContain(REDACTED);
    expect(isPlaceMapUrl(list!.map!.places[0]!.url)).toBe(false);
    expect(isPlaceMapUrl(list!.map!.places[1]!.url)).toBe(true);
  });

  it("a coordinate that reaches the answer unmasked and is a secret: the mask part, stored and streamed alike", async () => {
    knownSecrets.add(NUMBER, { fresh: true });
    const { app, f } = await start({ run: withSecret });
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 숫자");
    expect(JSON.stringify([a.parts, a.events])).not.toContain(NUMBER);
    expect(tables(a.parts)).toEqual([]);
    expectMaskPart(a);
  });
});

/** The list's place holds the `[숨김]` text part — the same part in storage and in its one stream update (C15). */
function expectMaskPart(a: { parts: MessagePart[]; events: unknown[] }) {
  const shown = publicParts(a.parts);
  const at = shown.findIndex((p) => p.type === "text" && p.text === REDACTED);
  expect(at).toBeGreaterThan(-1);
  const updates = a.events.filter((e) => (e as { type?: string }).type === "part_update");
  expect(updates).toEqual([
    expect.objectContaining({ partIndex: at, part: { type: "text", text: REDACTED } }),
  ]);
}

/**
 * The real skill runner (`sandboxedSkillRunner`: its checks, its secrets, its masking order — the skill's own secrets
 * as `[redacted]`, then every known one as `[숨김]`) around a stand-in process that prints `doc` — no python, no
 * network (#362 round 1: C8 and C15 through the real order).
 */
const NAVER_ID = "synthNaverIdQ7v2Lp9X";
const NAVER_SECRET = "synthNaverSecretW3k8Zr1M";
const PYTHON = { exe: "/opt/py/bin/python3.12", root: "/opt/py" };
const REAL_SKILL: BundledSkill = {
  ...MAP_PLACES_SKILL,
  dir: "/fixture/map-places-skill",
  entry: "/fixture/map-places-skill/scripts/map_places.py",
};

async function startReal(stdout: (query: string) => string) {
  const log: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      log.push(String(chunk));
      cb();
    },
  });
  const config = loadConfig({
    NODE_ENV: "test",
    NAVER_CLIENT_ID: NAVER_ID,
    NAVER_CLIENT_SECRET: NAVER_SECRET,
  });
  const exec = async (o: RunIsolatedOptions): Promise<RunResult> => {
    const input = JSON.parse(String(o.stdin)) as { query?: unknown };
    return { code: 0, signal: null, stdout: stdout(String(input.query)), stderr: "", killed: null };
  };
  const app = await buildApp(config, {
    db: createTestDb(),
    logStream: stream,
    runtimes: fake(),
    runs: { flushMs: 0, interruptGraceMs: 200 },
    mcp: {
      skills: [SELFTEST_SKILL, REAL_SKILL],
      python: PYTHON,
      secrets: config.skillSecrets,
      runSkill: sandboxedSkillRunner({
        python: PYTHON,
        secrets: config.skillSecrets,
        proxy: async () => ({ url: "http://127.0.0.1:9", port: 9 }),
        exec,
      }),
    },
  });
  closers.push(() => app.close());
  closers.push(() => {
    knownSecrets.remove(NAVER_ID);
    knownSecrets.remove(NAVER_SECRET);
  });
  const f = await createFamily(app);
  return { app, f, log };
}

describe("through the real runner's masking order (#362 round 1)", () => {
  const NUMBER = "126.9707123";
  afterEach(() => knownSecrets.remove(NUMBER));

  it("C15: a coordinate the runner masked — the mask part, stored and streamed alike; the model is told", async () => {
    knownSecrets.add(NUMBER, { fresh: true });
    const { app, f } = await startReal((query) =>
      JSON.stringify({
        ok: true,
        query,
        places: [
          { name: "합성 카페", address: "주소 1", lat: 37.5547, lng: 126.9707 },
          { name: "합성 서점", address: "주소 2", lat: 37.55, lng: Number(NUMBER) },
        ],
      }),
    );
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 숫자");
    expect(JSON.stringify([a.parts, a.events])).not.toContain(NUMBER);
    expect(tables(a.parts)).toEqual([]);
    expectMaskPart(a);
    expect(toolResult(a.parts)!.output).toEqual({ count: 0, places: [], shown: PLACES_HIDDEN });
  });

  it("C15: the skill's own secret in a row's words — shown as [숨김], that row without a link, stored and streamed alike", async () => {
    const { app, f } = await startReal(() =>
      JSON.stringify({
        ok: true,
        places: [
          { name: `합성 ${NAVER_SECRET} 가게`, address: "서울특별시 중구 합성동 1-1" },
          { name: "합성 서점", address: "주소 2", lat: 37.5512, lng: 126.9688 },
        ],
      }),
    );
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 가림");
    const [list] = tables(a.parts);
    expect(list!.rows[0]!.name).toBe(`합성 ${REDACTED} 가게`);
    expect(JSON.stringify([a.parts, a.events])).not.toContain(SKILL_REDACTED);
    expect(list!.map!.places.map((p) => isPlaceMapUrl(p.url))).toEqual([false, true]);
    expect(list!.map!.places[0]!.url).toBe("");
    const updates = a.events.filter((e) => (e as { type?: string }).type === "part_update");
    expect(updates).toEqual([expect.objectContaining({ part: list })]);
  });

  it("C8: the two search key values are nowhere — tool result, stored answer, stream, API, log, map frame, pins", async () => {
    const leaky = (query: string) =>
      JSON.stringify({
        ok: true,
        command: "search",
        provider: "naver_local_search",
        query,
        places: [
          {
            name: `합성 ${NAVER_ID} 카페`,
            category: NAVER_SECRET,
            address: "서울특별시 중구 합성동 1-1",
            roadAddress: "",
            lat: 37.5547,
            lng: 126.9707,
            mapUrl: `https://map.naver.com/?k=${NAVER_SECRET}`,
            link: `https://provider-home.example/${NAVER_ID}`,
          },
          { name: "합성 서점", category: "서점", address: `서울 ${NAVER_SECRET} 2-2`, roadAddress: "" },
        ],
        warnings: [`debug ${NAVER_ID}:${NAVER_SECRET}`],
      })
        // One of them spelled with a JSON escape: masked after decoding too.
        .replace(`서울 ${NAVER_SECRET}`, `서울 \\u0073${NAVER_SECRET.slice(1)}`);
    const { app, f, log } = await startReal(leaky);
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places 서울역 근처 카페");
    expect(a.run.status).toBe("done");
    const [list] = tables(a.parts);
    expect(list).toBeDefined();
    const messages = await app.inject({
      method: "GET",
      url: `/api/conversations/${c.id}/messages`,
      headers: { host: "localhost:3000", cookie: f.cookies.owner },
    });
    const run = await app.inject({
      method: "GET",
      url: `/api/runs/${a.run.id}`,
      headers: { host: "localhost:3000", cookie: f.cookies.owner },
    });
    const frame = await app.inject({ method: "GET", url: "/map-frame" });
    const everywhere = [
      JSON.stringify(toolResult(a.parts)!.output),
      JSON.stringify(a.parts),
      JSON.stringify(a.events),
      messages.body,
      run.body,
      log.join(""),
      frame.body,
      JSON.stringify(placePins(list!.map!)),
    ];
    for (const [i, text] of everywhere.entries()) {
      expect(text, String(i)).not.toContain(NAVER_ID);
      expect(text, String(i)).not.toContain(NAVER_SECRET);
      expect(text, String(i)).not.toContain(NAVER_SECRET.slice(1));
    }
    // What the screen shows instead: the mask, one kind of it; the rows whose words held a key have no link.
    expect(list!.rows.map((r) => r.name)).toEqual([`합성 ${REDACTED} 카페`, "합성 서점"]);
    expect(list!.map!.places.map((p) => isPlaceMapUrl(p.url))).toEqual([true, false]);
  });
});
