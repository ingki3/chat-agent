import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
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
  placeTablePart,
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
import type { McpTokens } from "../src/isolation/tokens.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import { RunManager } from "../src/runtime/runs.js";
import {
  FakeRuntime,
  defaultScript,
  fakeGateCount,
  releaseGate,
  type FakeScript,
  type FakeStep,
} from "../src/runtime/fake.js";
import { RUNS_MAX } from "../src/places/lists.js";
import { fixturePlaceOutput, fixturePlacesSkill } from "../src/runtime/fake-places.js";
import { knownSecrets } from "../src/secrets/known.js";
import { callOurTool } from "./helpers/live-mcp.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * #362 under the run manager: the places the model chose (#429) become one `table` part of the answer — at the tool's end and
 * never twice (C1·C16), the same in a share and a fork and readable by a build from before (C5), none for a failure
 * (C7), cleaned values only (C9), masked like any other part (C15). FakeRuntime `/places` makes the real MCP call; the
 * place search is the scripted one (fake-places.ts) — no python, no key, no network.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
type Db = ReturnType<typeof createTestDb>;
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

/**
 * The public index of the place list in a `/places <words>` answer: a text, the search and its result, the choice of
 * the places (#429) and its result, then the list.
 */
const LIST_AT = 5;

const tables = (parts: readonly MessagePart[]) =>
  parts.filter((p): p is Extract<MessagePart, { type: "table" }> => p.type === "table");
const toolResult = (parts: readonly MessagePart[]) =>
  parts.find((p): p is Extract<MessagePart, { type: "tool_result" }> => p.type === "tool_result");

describe("the place list in the answer (#362)", () => {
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

/** The answer's messages as the API answers them (200), read with the schema a page reads them with. */
const readBack = async (app: App, cookie: string, conversationId: string) => {
  const res = await app.inject({
    method: "GET",
    url: `/api/conversations/${conversationId}/messages`,
    headers: { host: "localhost:3000", cookie },
  });
  expect(res.statusCode, res.body).toBe(200);
  const items = z.object({ items: z.array(Message) }).parse(res.json()).items;
  return { parts: items.at(-1)!.parts, body: res.body };
};
/**
 * The ended run's stream as a page replays it over HTTP (`GET /api/runs/:id/events`), read with the stream's schema:
 * every event, in order — a frame the server would not send ends the stream early (`secrets.payload_blocked`).
 */
const replayed = async (app: App, cookie: string, runId: string) => {
  const res = await app.inject({
    method: "GET",
    url: `/api/runs/${runId}/events`,
    headers: { host: "localhost:3000", cookie },
  });
  expect(res.statusCode).toBe(200);
  const events = res.body.split("\n\n").flatMap((frame) => {
    const data = frame.split("\n").find((l) => l.startsWith("data: "));
    return data ? [StreamEvent.parse(JSON.parse(data.slice("data: ".length)))] : [];
  });
  return { events, body: res.body };
};
/** The run's events as stored, in order. */
const storedEvents = (db: Db, runId: string) =>
  (
    db.$client.prepare("select data from run_events where run_id = ? order by seq").all(runId) as {
      data: string;
    }[]
  ).map((r) => r.data);

/**
 * #429: a search finds candidates, the model chooses the answer's one list among them — once. The search and the
 * choice are real calls of our MCP server; "chosen, not stored yet" is made by such calls beside a run held at a gate
 * (its own tool end never comes).
 */
describe("one place list per answer, of the places the model chose (#429)", () => {
  const SEARCH: FakeStep = { call: "skill_map-places-skill", input: { query: "서울역 근처 카페" } };
  const SHOW: FakeStep = { showPlaces: "all" };
  const names = (l: Extract<MessagePart, { type: "table" }>) => l.rows.map((r) => r.name);
  let no = 0;
  /** Starts an answer of `steps` (each `gate` step's name is replaced by one of its own). */
  const held = async (steps: FakeStep[], run?: SkillRunner) => {
    const gate = `places-429-${++no}`;
    const script: FakeScript = (input, memory) =>
      input.text === "/held" ? steps.map((s) => ("gate" in s ? { gate } : s)) : defaultScript(input, memory);
    const t = await start({ script, ...(run ? { run } : {}) });
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const before = fakeGateCount();
    const r = await post(t.app, t.f.cookies.owner, c.id, "/held");
    for (let i = 0; fakeGateCount() === before; i++) {
      if (i > 500) throw new Error("never at the gate");
      await new Promise((res) => setTimeout(res, 10));
    }
    const parts = () => t.app.conversations!.messageById(r.assistantMessageId)!.parts as MessagePart[];
    /** The place search called beside the run, for this run (its scope): what the model would get. */
    const call = async (args: Record<string, unknown>) => {
      const { url } = await t.app.mcp!.endpoint();
      const tokens = (t.app.mcp as unknown as { tokens: McpTokens }).tokens;
      const token = tokens.issue({ userId: t.f.users.owner.id, conversationId: c.id, runId: r.id });
      const res = await callOurTool(url, token, "skill_map-places-skill", args);
      return JSON.parse(res.content[0]!.text!) as { places: { n?: number; id: string }[] };
    };
    const stop = async () => {
      const res = await t.app.inject({
        method: "POST",
        url: `/api/runs/${r.id}/interrupt`,
        headers: headers(t.f.cookies.owner),
        payload: {},
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    return { ...t, c, run: r, parts, call, stop, release: () => releaseGate(gate) };
  };

  it("C1: two searches, one place of each — one list, only the chosen, numbered from 1 in the order chosen; streamed once", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places-pick 서울역 근처 카페");
    expect(a.run.status).toBe("done");
    const lists = tables(a.parts);
    expect(lists).toHaveLength(1);
    expect(lists[0]!.rows).toEqual([
      { n: 1, name: "합성 다른 동네 찻집", category: "카페", address: "서울특별시 종로구 예시로 7" },
      { n: 2, name: "합성 서점", category: "서점", address: "서울특별시 용산구 예시로 22" },
    ]);
    expect(placePins(lists[0]!.map!)).toEqual([
      { n: 1, lat: 37.5721, lng: 126.9794 },
      { n: 2, lat: 37.5512, lng: 126.9688 },
    ]);
    const updates = a.events.filter((e) => (e as { type?: string }).type === "part_update");
    expect(updates).toEqual([expect.objectContaining({ part: lists[0] })]);
  });

  it("C2: searched and nothing chosen — no list, the answer's text as it is", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const a = await ask(app, f.cookies.owner, c.id, "/places-only 서울역 근처 카페");
    expect(a.run.status).toBe("done");
    expect(a.parts.map((p) => p.type)).toEqual(["text", "tool_call", "tool_result", "text"]);
    expect(a.parts.at(-1)).toEqual({ type: "text", text: "찾은 장소를 정리했어요." });
    expect(a.events.filter((e) => (e as { type?: string }).type === "part_update")).toEqual([]);
  });

  it("C2: no room for one more answer's places — no list, the answer's text as it is; an answer done keeps nothing", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const lists = app.mcp!.placeLists;
    const at = { name: "합성 가게", category: "", address: "주소", roadAddress: "", lat: null, lng: null };
    for (let i = 0; i < RUNS_MAX; i++) lists.found(`other-${i}`, "t", [at]);
    const a = await ask(app, f.cookies.owner, c.id, "/places-only 서울역 근처 카페");
    expect(a.run.status).toBe("done");
    expect(tables(a.parts)).toEqual([]);
    expect(JSON.stringify(toolResult(a.parts)!.output)).toContain("skill_busy");
    expect(a.parts.at(-1)!.type).toBe("text");
    lists.release("other-0");
    const b = await ask(app, f.cookies.owner, c.id, "/places 서울역 근처 카페");
    expect(tables(b.parts)).toHaveLength(1);
    expect(lists.size).toBe(RUNS_MAX - 1);
  });

  it("C5: a conversation deleted while its answer is written keeps no places", async () => {
    const t = await held([SEARCH, SHOW, { gate: "" }, { text: "끝." }]);
    expect(t.app.mcp!.placeLists.size).toBe(1);
    t.app.conversations!.delete(t.c.id);
    expect(t.app.mcp!.placeLists.size).toBe(0);
    t.release();
  });

  it("C4: two choices at once — one list, the one both calls were answered with", async () => {
    const t = await held([{ text: "찾는 중. " }, { gate: "" }, { text: "끝." }]);
    const ids = (await t.call({ query: "서울역 근처 카페" })).places.map((p) => p.id);
    const got = await Promise.all([t.call({ show: [ids[0]!] }), t.call({ show: [ids[1]!, ids[2]!] })]);
    expect(got[0]!.places).toEqual(got[1]!.places);
    t.release();
    const a = await waitRun(t.app, t.run.id);
    expect(tables(a.parts)).toHaveLength(1);
    const chosen = got[0]!.places.map((p) => ids.indexOf(p.id));
    expect(names(tables(a.parts)[0]!)).toEqual(
      chosen.map((i) => ["합성 카페 역앞점", "합성 서점", "합성 빵집"][i]),
    );
  });

  it("C5: the list is stored and streamed at the choice's end, while the answer is still written", async () => {
    const t = await held([SEARCH, SHOW, { gate: "" }, { text: "끝." }]);
    expect(t.app.runs!.get(t.run.id)!.endedAt).toBeNull();
    expect(tables(t.parts())).toHaveLength(1);
    const update = () =>
      t.app.runs!.eventsAfter(t.run.id, -1).filter((e) => (e.data as StreamEvent).type === "part_update");
    expect(update()).toHaveLength(1);
    t.release();
    const a = await waitRun(t.app, t.run.id);
    expect(tables(a.parts)).toHaveLength(1);
    expect(update()).toHaveLength(1);
  });

  // The state table of the plan: what the answer keeps, by how far its places were when it ended.
  const PHASES = [
    { phase: "candidates only", steps: [SEARCH], choose: false, lists: 0, restarted: 0 },
    { phase: "chosen, not stored yet", steps: [], choose: true, lists: 1, restarted: 0 },
    { phase: "stored", steps: [SEARCH, SHOW], choose: false, lists: 1, restarted: 1 },
  ];
  describe.each(PHASES)("C5: $phase", ({ steps, choose, lists, restarted }) => {
    const chosen = async (t: Awaited<ReturnType<typeof held>>) => {
      if (!choose) return;
      const ids = (await t.call({ query: "서울역 근처 카페" })).places.map((p) => p.id);
      await t.call({ show: ids });
      expect(tables(t.parts())).toEqual([]);
    };
    const start = (last: FakeStep) => held([{ text: "글. " }, ...steps, { gate: "" }, last]);

    it(`stopped: ${lists} list(s), and none added after it`, async () => {
      const t = await start({ text: "끝." });
      await chosen(t);
      await t.stop();
      const a = await waitRun(t.app, t.run.id);
      expect(a.run.status).toBe("interrupted");
      expect(tables(a.parts)).toHaveLength(lists);
      // A search and a choice that come after the stop add nothing.
      await t.call({ query: "다른 동네" });
      expect(await t.call({ show: ["aaaaaa-1"] })).toEqual({ error: "skill_not_allowed" });
      expect(tables(t.parts())).toHaveLength(lists);
      // Nothing of the run is kept (nor after the late calls): its end released it.
      expect(t.app.mcp!.placeLists.size).toBe(0);
    });

    it(`failed: ${lists} list(s)`, async () => {
      const t = await start({ fail: "fake failure" });
      await chosen(t);
      t.release();
      const a = await waitRun(t.app, t.run.id);
      expect(a.run.status).toBe("failed");
      expect(tables(a.parts)).toHaveLength(lists);
      expect(t.app.mcp!.placeLists.size).toBe(0);
    });

    it(`the server restarted: ${restarted} list(s), the answer failed`, async () => {
      const t = await start({ text: "끝." });
      await chosen(t);
      // The next process: the stored rows, and no memory of the run.
      const manager = new RunManager(t.db, t.app.conversations!, new RuntimeRegistry(), t.app.appEvents);
      expect(manager.recover()).toBe(1);
      expect(manager.get(t.run.id)!.status).toBe("failed");
      expect(tables(t.parts())).toHaveLength(restarted);
      t.release();
    });
  });

  it("C6: a secret registered between the search and the choice — masked in the list, stored and streamed alike", async () => {
    const secret = "synthBetween429Kx7";
    const t = await held([SEARCH, { gate: "" }, SHOW, { text: "끝." }], async () => ({
      ok: true,
      output: {
        ok: true,
        places: [
          { name: `합성 ${secret} 가게`, address: "주소 1", roadAddress: "" },
          { name: "합성 서점", address: "주소 2", roadAddress: "", lat: 37.5512, lng: 126.9688 },
        ],
      },
    }));
    knownSecrets.add(secret);
    try {
      t.release();
      const a = await waitRun(t.app, t.run.id);
      const [list] = tables(a.parts);
      expect(names(list!)).toEqual([`합성 ${REDACTED} 가게`, "합성 서점"]);
      expect(list!.map!.places.map((p) => isPlaceMapUrl(p.url))).toEqual([false, true]);
      const updates = a.events.filter((e) => (e as { type?: string }).type === "part_update");
      expect(updates).toEqual([expect.objectContaining({ part: list })]);
      expect((await readBack(t.app, t.f.cookies.owner, t.c.id)).body).not.toContain(secret);
    } finally {
      knownSecrets.remove(secret);
    }
  });

  it("C7: a stored answer with two lists reads as it was; a new answer reads in a build of #362 — the list and its map", async () => {
    const { app, f } = await start();
    const c = app.conversations!.create(f.users.owner.id);
    const place = (name: string) => ({
      name,
      category: "카페",
      address: "주소",
      roadAddress: "",
      lat: 37.55,
      lng: 126.97,
    });
    const old: MessagePart[] = [
      { type: "text", text: "두 곳을 찾았어요." },
      placeTablePart([place("합성 가"), place("합성 나")], "2026-12-24 10:00 KST"),
      placeTablePart([place("합성 다")], "2026-12-24 10:01 KST"),
      { type: "text", text: "두 번째 목록이 좋아요." },
    ];
    app.conversations!.append(c.id, { role: "assistant", parts: old });
    expect((await readBack(app, f.cookies.owner, c.id)).parts).toEqual(old);

    // The `table` part as the build of #362 has it — a copy fixed here, not the shared schema.
    const cell = z.union([z.string(), z.number(), z.null()]);
    const Table362 = z.strictObject({
      type: z.literal("table"),
      columns: z.array(z.strictObject({ key: z.string(), label: z.string() })),
      rows: z.array(z.record(z.string(), cell)),
      source: z.string(),
      asOf: z.string(),
      map: z.strictObject({
        provider: z.literal("naver_local_search"),
        places: z
          .array(z.strictObject({ lat: z.number().nullable(), lng: z.number().nullable(), url: z.string() }))
          .max(5),
      }),
    });
    await ask(app, f.cookies.owner, c.id, "/places-pick 서울역 근처 카페");
    const lists = (await readBack(app, f.cookies.owner, c.id)).parts.filter((p) => p.type === "table");
    expect(lists).toHaveLength(1);
    const read = Table362.parse(lists[0]);
    expect(read.columns.map((col) => col.key)).toEqual(["n", "name", "category", "address"]);
    expect(read.rows).toHaveLength(2);
    expect(read.map.places).toHaveLength(2);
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
    for (const v of [
      SECRET,
      NUMBER,
      "37.5546800",
      `"lng":${NUMBER},"url"`,
      "synthFarSecret7Qw3Zp",
      ...UNIT_VALUES,
    ])
      knownSecrets.remove(v);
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

  /**
   * #362 round 3 (C15): a value registered after the answer was stored, the run's first place at 37.55468 and the
   * given `NUMBER` — its link `…query=37.5546800%2C126.9707123`. Wherever it is read the list is what storage keeps
   * (the one judgement, `judgePlaceLists`): the coordinate as the runner gave it (round 2); the link's 7-decimal form
   * of the other coordinate, which the stored rules mask at the end of the number's shorter text too; part of the
   * place's JSON text, held by no value — found only when the part's JSON text is checked.
   */
  const LAT = 37.55468;
  const LATER = [
    { what: "a coordinate as the runner gave it", value: NUMBER },
    { what: "a coordinate as its link writes it (7 decimals)", value: "37.5546800" },
    { what: "part of the place's JSON text, in no value", value: `"lng":${NUMBER},"url"` },
  ];
  const later: SkillRunner = async () => ({
    ok: true,
    output: {
      ok: true,
      places: [
        {
          name: "합성 가게",
          category: "카페",
          address: "주소 1",
          roadAddress: "",
          lat: LAT,
          lng: Number(NUMBER),
        },
        {
          name: "합성 서점",
          category: "서점",
          address: "주소 2",
          roadAddress: "",
          lat: 37.5512,
          lng: 126.9688,
        },
      ],
    },
  });
  /** The answer, its place list stored as a table holding `value` in its JSON text. */
  const laterAnswer = async (app: App, cookie: string, conversationId: string, value: string) => {
    const a = await ask(app, cookie, conversationId, "/places 나중");
    const [list] = tables(a.parts);
    expect(list!.map!.places[0]!.url).toBe(
      `https://www.google.com/maps/search/?api=1&query=37.5546800%2C${NUMBER}`,
    );
    expect(JSON.stringify(list)).toContain(value);
    return a;
  };
  /** The `[숨김]` part where the list was: in the message, and in the replay's one update — the whole stream, to `done`. */
  const expectHiddenEverywhere = async (
    t: { app: App; db: Db },
    cookie: string,
    conversationId: string,
    runId: string,
    value: string,
  ) => {
    const { app, db } = t;
    const read = await readBack(app, cookie, conversationId);
    expect(tables(read.parts)).toEqual([]);
    const at = read.parts.findIndex((p) => p.type === "text" && p.text === REDACTED);
    expect(at).toBeGreaterThan(-1);
    const replay = await replayed(app, cookie, runId);
    expect(replay.events).toHaveLength(storedEvents(db, runId).length);
    expect(replay.events.at(-1)).toMatchObject({ type: "done", status: "complete" });
    expect(replay.events.filter((e) => e.type === "part_update")).toEqual([
      expect.objectContaining({ partIndex: at, part: { type: "text", text: REDACTED } }),
    ]);
    expect(read.body).not.toContain(value);
    expect(replay.body).not.toContain(value);
  };

  describe.each(LATER)("C15 round 3: $what, registered after the answer was stored", ({ value }) => {
    it("right after (no rescrub yet): the messages API answers 200 and the stream replays whole over HTTP — both the [숨김] part", async () => {
      const t = await start({ run: later, rescrubDelayMs: 600_000 });
      const { app, f } = t;
      const c = app.conversations!.create(f.users.owner.id);
      const a = await laterAnswer(app, f.cookies.owner, c.id, value);
      // Registered now; the background rescrub has not run (it waits 10 minutes here).
      knownSecrets.add(value);
      await expectHiddenEverywhere(t, f.cookies.owner, c.id, a.run.id, value);
    });

    it("after the background rescrub: the stored message and the stored update are that part, no event deleted — read and replayed the same", async () => {
      const t = await start({ run: later, rescrubDelayMs: 0 });
      const { app, f, db } = t;
      const c = app.conversations!.create(f.users.owner.id);
      const a = await laterAnswer(app, f.cookies.owner, c.id, value);
      const before = storedEvents(db, a.run.id);
      knownSecrets.add(value);
      await app.storedRescrub!.idle();
      const stored = app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[];
      expect(tables(stored)).toEqual([]);
      expect(JSON.stringify(stored)).not.toContain(value);
      const after = storedEvents(db, a.run.id);
      expect(after).toHaveLength(before.length);
      expect(after.join("")).not.toContain(value);
      expect(after.map((d) => JSON.parse(d) as StreamEvent).filter((e) => e.type === "part_update")).toEqual([
        expect.objectContaining({ part: { type: "text", text: REDACTED } }),
      ]);
      await expectHiddenEverywhere(t, f.cookies.owner, c.id, a.run.id, value);
    });
  });

  /**
   * #362 round 4 (C15, the reviewer's reproductions): values at the boundaries of the list's real units. The answer's
   * parts are [text, the search and its result, the choice and its result, the list, text]: in the message's parts array the list follows a part
   * (`,{"type":"table"…`) and is followed by one (`…},{"type":"text"…`); in its update event it follows `"part":` and is
   * followed by the event's `}`; in a share the tool result before it has no output (`"output":null},`). And two a
   * unit that does not exist would hold — `[` before the list or `]` after it: it is neither the first part nor the last.
   * Where each value is in the answer is checked first, on the rows and responses themselves.
   */
  // The list's last characters — from inside its last link, so that no value of it ends in 8 or more of them (else the
  // masked tail of that value alone would hide the list: these values are only at the boundaries).
  const LIST_END = `9688000"}]}}`;
  const UNITS = [
    {
      what: "the message's parts before the list",
      value: `,{"type":"table"`,
      at: ["message", "api", "share"],
    },
    {
      what: "the message's parts after the list",
      value: `${LIST_END},{"type":"text"`,
      at: ["message", "api", "share"],
    },
    { what: "the update event before the list", value: `"part":{"type":"table"`, at: ["event"] },
    { what: "the update event after the list", value: `${LIST_END}}`, at: ["event"] },
    { what: "a share's message before the list", value: `"output":null},{"type":"table"`, at: ["share"] },
  ] as const;
  const VIRTUAL = [
    { what: "a `[` before the list, which no unit has", value: `[{"type":"table","columns":` },
    { what: "a `]` after the list, which no unit has", value: `${LIST_END}]` },
  ] as const;
  const UNIT_VALUES = [...UNITS, ...VIRTUAL].map((u) => u.value);

  /** The answer with a live share of it: the stored rows, the API's and the share's bodies — before any registration. */
  const unitAnswer = async (t: { app: App; db: Db; f: Awaited<ReturnType<typeof createFamily>> }) => {
    const { app, db, f } = t;
    const c = app.conversations!.create(f.users.owner.id);
    const a = await laterAnswer(app, f.cookies.owner, c.id, LIST_END);
    const share = await app.inject({
      method: "POST",
      url: `/api/conversations/${c.id}/shares`,
      headers: headers(f.cookies.owner),
      payload: { target: { audience: "users", userIds: [f.users.shared.id] }, mode: "live" },
    });
    expect(share.statusCode, share.body).toBe(201);
    const shareId = (share.json() as { id: string }).id;
    const units = {
      message: (
        db.$client.prepare("select parts from messages where id = ?").get(a.run.assistantMessageId) as {
          parts: string;
        }
      ).parts,
      event: storedEvents(db, a.run.id).find((d) => (JSON.parse(d) as StreamEvent).type === "part_update")!,
      api: (await readBack(app, f.cookies.owner, c.id)).body,
      share: (await sharedRead(app, f.cookies.shared, shareId)).body,
    };
    return { c, a, shareId, units, list: tables(a.parts)[0]! };
  };
  /** The share as its viewer reads it (200): the answer's parts. */
  const sharedRead = async (app: App, cookie: string, shareId: string) => {
    const res = await app.inject({
      method: "GET",
      url: `/api/shares/${shareId}/view`,
      headers: { host: "localhost:3000", cookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    const messages = (res.json() as { messages: { role: string; parts: MessagePart[] }[] }).messages;
    return { parts: messages.filter((m) => m.role === "assistant").at(-1)!.parts, body: res.body };
  };
  /** The list as the share's viewer reads it: the same part, where the owner has it. */
  const expectShared = async (
    app: App,
    cookie: string,
    shareId: string,
    part: MessagePart,
    value: string,
  ) => {
    const shared = await sharedRead(app, cookie, shareId);
    expect(shared.parts[LIST_AT]).toEqual(part);
    expect(shared.body).not.toContain(value);
  };
  /** The list kept everywhere: the message, the share and the whole replay — the table as stored. */
  const expectKeptEverywhere = async (
    t: { app: App; db: Db },
    cookie: string,
    conversationId: string,
    runId: string,
    list: MessagePart,
  ) => {
    const read = await readBack(t.app, cookie, conversationId);
    expect(read.parts[LIST_AT]).toEqual(list);
    const replay = await replayed(t.app, cookie, runId);
    expect(replay.events).toHaveLength(storedEvents(t.db, runId).length);
    expect(replay.events.at(-1)).toMatchObject({ type: "done", status: "complete" });
    expect(replay.events.filter((e) => e.type === "part_update")).toEqual([
      expect.objectContaining({ partIndex: LIST_AT, part: list }),
    ]);
  };

  describe.each(UNITS)(
    "C15 round 4: a value at $what, registered after the answer was stored",
    ({ value, at }) => {
      it("is where it is said to be — and right after, the list is the [숨김] part in the message, the share and the whole replay", async () => {
        const t = await start({ run: later, rescrubDelayMs: 600_000 });
        const { app, f } = t;
        const { c, a, shareId, units } = await unitAnswer(t);
        for (const unit of ["message", "event", "api", "share"] as const)
          expect(units[unit].includes(value), unit).toBe((at as readonly string[]).includes(unit));
        knownSecrets.add(value);
        await expectHiddenEverywhere(t, f.cookies.owner, c.id, a.run.id, value);
        await expectShared(app, f.cookies.shared, shareId, { type: "text", text: REDACTED }, value);
      });

      it("after the background rescrub: the stored message and the stored update are that part, no event deleted", async () => {
        const t = await start({ run: later, rescrubDelayMs: 0 });
        const { app, f, db } = t;
        const { c, a, shareId } = await unitAnswer(t);
        const before = storedEvents(db, a.run.id);
        knownSecrets.add(value);
        await app.storedRescrub!.idle();
        const stored = app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[];
        expect(publicParts(stored)[LIST_AT]).toEqual({ type: "text", text: REDACTED });
        const after = storedEvents(db, a.run.id);
        expect(after).toHaveLength(before.length);
        expect(
          after.map((d) => JSON.parse(d) as StreamEvent).filter((e) => e.type === "part_update"),
        ).toEqual([expect.objectContaining({ partIndex: LIST_AT, part: { type: "text", text: REDACTED } })]);
        expect([JSON.stringify(stored), ...after].join("")).not.toContain(value);
        await expectHiddenEverywhere(t, f.cookies.owner, c.id, a.run.id, value);
        await expectShared(app, f.cookies.shared, shareId, { type: "text", text: REDACTED }, value);
      });
    },
  );

  describe.each(VIRTUAL)("C15 round 4: $what, registered after the answer was stored", ({ value }) => {
    it("is in no unit — and the list stays the table in the message, the share and the whole replay", async () => {
      const t = await start({ run: later, rescrubDelayMs: 600_000 });
      const { app, f } = t;
      const { c, a, shareId, units, list } = await unitAnswer(t);
      for (const unit of ["message", "event", "api", "share"] as const)
        expect(units[unit].includes(value), unit).toBe(false);
      knownSecrets.add(value);
      await expectKeptEverywhere(t, f.cookies.owner, c.id, a.run.id, list);
      await expectShared(app, f.cookies.shared, shareId, list, value);
    });

    it("after the background rescrub: stored as it was, read and replayed the same", async () => {
      const t = await start({ run: later, rescrubDelayMs: 0 });
      const { app, f, db } = t;
      const { c, a, shareId, list } = await unitAnswer(t);
      const message = app.conversations!.messageById(a.run.assistantMessageId)!.parts;
      const before = storedEvents(db, a.run.id);
      knownSecrets.add(value);
      await app.storedRescrub!.idle();
      expect(app.conversations!.messageById(a.run.assistantMessageId)!.parts).toEqual(message);
      expect(storedEvents(db, a.run.id)).toEqual(before);
      await expectKeptEverywhere(t, f.cookies.owner, c.id, a.run.id, list);
      await expectShared(app, f.cookies.shared, shareId, list, value);
    });
  });

  it.each([
    ...UNITS.map((u) => ({ what: u.what, value: u.value, hidden: true })),
    ...VIRTUAL.map((u) => ({ what: u.what, value: u.value, hidden: false })),
  ])(
    "C15 round 4: a restart's partial answer with a value at $what — saved as it is read",
    async ({ value, hidden }) => {
      const { app, f, db } = await start({ run: later, rescrubDelayMs: 600_000 });
      const c = app.conversations!.create(f.users.owner.id);
      const a = await laterAnswer(app, f.cookies.owner, c.id, LIST_END);
      const list = tables(a.parts)[0]!;
      db.$client.prepare("update runs set status = 'running', ended_at = null where id = ?").run(a.run.id);
      knownSecrets.add(value);
      const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
      expect(manager.recover()).toBe(1);
      const stored = app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[];
      expect(publicParts(stored)[LIST_AT]).toEqual(hidden ? { type: "text", text: REDACTED } : list);
      // And read so.
      expect((await readBack(app, f.cookies.owner, c.id)).parts[LIST_AT]).toEqual(
        hidden ? { type: "text", text: REDACTED } : list,
      );
    },
  );

  /**
   * #362 round 5 (C15, the reviewer's reproductions): an update event is a unit only where one is really there to be
   * replayed — a fork's copy has no run of its own, and a run's events expire an hour after it ended (the stream then
   * answers 410) and are purged. A value at the event's boundary leaves such a list as it is: a list is replaced only
   * by a value in a unit it is really in. And an answer is judged as it ends: a value registered before it was written
   * gives what one registered after it gives — the interim form (the list last in the array) is not the answer.
   */
  const EVENT_ONLY = UNITS.filter((u) => (u.at as readonly string[]).join() === "event");
  type Family = Awaited<ReturnType<typeof createFamily>>;
  /** The share's fork: the copy's conversation and its answer — a copy, with no run. */
  const forkedCopy = async (app: App, db: Db, f: Family, shareId: string) => {
    const fork = await app.inject({
      method: "POST",
      url: `/api/shares/${shareId}/fork`,
      headers: headers(f.cookies.shared),
      payload: {},
    });
    expect(fork.statusCode, fork.body).toBe(201);
    const copyId = (fork.json() as { conversation: { id: string } }).conversation.id;
    const answer = app
      .conversations!.messages(copyId, { limit: 100 })
      .filter((m) => m.role === "assistant")
      .at(-1)!;
    expect(
      db.$client.prepare("select count(*) as n from runs where assistant_message_id = ?").get(answer.id),
    ).toEqual({ n: 0 });
    return { copyId, answerId: answer.id };
  };
  /** The run ended two hours ago (its events expired); `purge`: and they were purged. */
  const expire = (app: App, db: Db, runId: string, purge: boolean) => {
    db.$client.prepare("update runs set ended_at = ? where id = ?").run(Date.now() - 2 * 3600_000, runId);
    if (purge) expect(app.runs!.purgeEvents()).toBeGreaterThan(0);
  };
  const replayStatus = async (app: App, cookie: string, runId: string) =>
    (
      await app.inject({
        method: "GET",
        url: `/api/runs/${runId}/events`,
        headers: { host: "localhost:3000", cookie },
      })
    ).statusCode;

  describe.each(EVENT_ONLY)("C15 round 5: a value at $what, and no such event", ({ value }) => {
    it("a fork's copy (no run): right after, the copy's list stays the table — the original's is the [숨김] part", async () => {
      const t = await start({ run: later, rescrubDelayMs: 600_000 });
      const { app, f, db } = t;
      const { c, shareId, list } = await unitAnswer(t);
      const { copyId } = await forkedCopy(app, db, f, shareId);
      knownSecrets.add(value);
      expect(tables((await readBack(app, f.cookies.shared, copyId)).parts)).toEqual([list]);
      expect((await readBack(app, f.cookies.owner, c.id)).parts[LIST_AT]).toEqual({
        type: "text",
        text: REDACTED,
      });
    });

    it("a fork's copy (no run): after the background rescrub, the copy is stored as it was", async () => {
      const t = await start({ run: later, rescrubDelayMs: 0 });
      const { app, f, db } = t;
      const { shareId, list } = await unitAnswer(t);
      const { copyId, answerId } = await forkedCopy(app, db, f, shareId);
      await app.storedRescrub!.idle();
      const before = app.conversations!.messageById(answerId)!.parts;
      knownSecrets.add(value);
      await app.storedRescrub!.idle();
      expect(app.conversations!.messageById(answerId)!.parts).toEqual(before);
      expect(tables((await readBack(app, f.cookies.shared, copyId)).parts)).toEqual([list]);
    });

    it.each([{ purged: true }, { purged: false }])(
      "events expired (purged: $purged): right after, the list stays the table — the stream answers 410",
      async ({ purged }) => {
        const t = await start({ run: later, rescrubDelayMs: 600_000 });
        const { app, f, db } = t;
        const { c, a, shareId, list } = await unitAnswer(t);
        expire(app, db, a.run.id, purged);
        knownSecrets.add(value);
        expect((await readBack(app, f.cookies.owner, c.id)).parts[LIST_AT]).toEqual(list);
        await expectShared(app, f.cookies.shared, shareId, list, value);
        expect(await replayStatus(app, f.cookies.owner, a.run.id)).toBe(410);
      },
    );

    it.each([{ purged: true }, { purged: false }])(
      "events expired (purged: $purged): after the background rescrub, the message as it was; no stored event deleted or holding the value",
      async ({ purged }) => {
        const t = await start({ run: later, rescrubDelayMs: 0 });
        const { app, f, db } = t;
        const { c, a, list } = await unitAnswer(t);
        expire(app, db, a.run.id, purged);
        await app.storedRescrub!.idle();
        const message = app.conversations!.messageById(a.run.assistantMessageId)!.parts;
        const before = storedEvents(db, a.run.id);
        expect(before.length > 0).toBe(!purged);
        knownSecrets.add(value);
        await app.storedRescrub!.idle();
        expect(app.conversations!.messageById(a.run.assistantMessageId)!.parts).toEqual(message);
        const after = storedEvents(db, a.run.id);
        expect(after).toHaveLength(before.length);
        expect(after.join("")).not.toContain(value);
        expect((await readBack(app, f.cookies.owner, c.id)).parts[LIST_AT]).toEqual(list);
      },
    );
  });

  describe.each(VIRTUAL)("C15 round 5: $what, registered before the answer", ({ value }) => {
    it("the finished answer is what one registered after it is: the table — read, replayed to `done`, stored, and in every stored update", async () => {
      const t = await start({ run: later, rescrubDelayMs: 600_000 });
      const { app, f, db } = t;
      knownSecrets.add(value);
      const c = app.conversations!.create(f.users.owner.id);
      const a = await ask(app, f.cookies.owner, c.id, "/places 나중");
      const read = await readBack(app, f.cookies.owner, c.id);
      const [list] = tables(read.parts);
      expect(list).toBeDefined();
      expect(read.parts[LIST_AT]).toEqual(list);
      expect(
        publicParts(app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[])[
          LIST_AT
        ],
      ).toEqual(list);
      const replay = await replayed(app, f.cookies.owner, a.run.id);
      expect(replay.events).toHaveLength(storedEvents(db, a.run.id).length);
      expect(replay.events.at(-1)).toMatchObject({ type: "done", status: "complete" });
      const updates = replay.events.filter((e) => e.type === "part_update");
      expect(updates.length).toBeGreaterThan(0);
      for (const u of updates) expect(u).toMatchObject({ partIndex: LIST_AT, part: list });
      const stored = storedEvents(db, a.run.id)
        .map((d) => JSON.parse(d) as StreamEvent)
        .filter((e) => e.type === "part_update");
      for (const u of stored) expect(u).toMatchObject({ partIndex: LIST_AT, part: list });
    });
  });

  describe.each(UNITS)("C15 round 5: $what, registered before the answer", ({ value }) => {
    it("the finished answer is what one registered after it is: the [숨김] part — read, replayed to `done`, stored", async () => {
      const t = await start({ run: later, rescrubDelayMs: 600_000 });
      const { app, f, db } = t;
      knownSecrets.add(value);
      const c = app.conversations!.create(f.users.owner.id);
      const a = await ask(app, f.cookies.owner, c.id, "/places 나중");
      expect(tables((await readBack(app, f.cookies.owner, c.id)).parts)).toEqual([]);
      expect(
        publicParts(app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[])[
          LIST_AT
        ],
      ).toEqual({
        type: "text",
        text: REDACTED,
      });
      const replay = await replayed(app, f.cookies.owner, a.run.id);
      expect(replay.events).toHaveLength(storedEvents(db, a.run.id).length);
      expect(replay.events.at(-1)).toMatchObject({ type: "done", status: "complete" });
      expect([replay.body, ...storedEvents(db, a.run.id)].join("")).not.toContain(value);
    });
  });

  it.each(UNITS.map((u) => ({ what: u.what, value: u.value })))(
    "C15 round 5: a restart's partial answer with a value at $what — the run's stored update is the message's part too",
    async ({ value }) => {
      const { app, f, db } = await start({ run: later, rescrubDelayMs: 600_000 });
      const c = app.conversations!.create(f.users.owner.id);
      const a = await laterAnswer(app, f.cookies.owner, c.id, LIST_END);
      db.$client.prepare("update runs set status = 'running', ended_at = null where id = ?").run(a.run.id);
      const before = storedEvents(db, a.run.id);
      knownSecrets.add(value);
      const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
      expect(manager.recover()).toBe(1);
      const after = storedEvents(db, a.run.id);
      expect(after.length).toBeGreaterThanOrEqual(before.length);
      expect(after.map((d) => JSON.parse(d) as StreamEvent).filter((e) => e.type === "part_update")).toEqual([
        expect.objectContaining({ partIndex: LIST_AT, part: { type: "text", text: REDACTED } }),
      ]);
      expect(after.join("")).not.toContain(value);
      expect((await readBack(app, f.cookies.owner, c.id)).parts[LIST_AT]).toEqual({
        type: "text",
        text: REDACTED,
      });
    },
  );

  it("C15 round 3: a restart's partial answer is saved again with its place list as it is read — never a coordinate turned into text", async () => {
    const { app, f, db } = await start({ run: later, rescrubDelayMs: 600_000 });
    const c = app.conversations!.create(f.users.owner.id);
    const a = await laterAnswer(app, f.cookies.owner, c.id, NUMBER);
    // The process died mid-run (as stored), and the coordinate became a known secret meanwhile.
    db.$client.prepare("update runs set status = 'running', ended_at = null where id = ?").run(a.run.id);
    knownSecrets.add(NUMBER);
    const manager = new RunManager(db, app.conversations!, new RuntimeRegistry(), app.appEvents);
    expect(manager.recover()).toBe(1);
    const stored = app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[];
    expect(tables(stored)).toEqual([]);
    expect(stored).toContainEqual({ type: "text", text: REDACTED });
    expect(JSON.stringify(stored)).not.toContain(NUMBER);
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

async function startReal(
  stdout: (query: string) => string,
  o: { rescrubDelayMs?: number; shared?: boolean } = {},
) {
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
    ...(o.rescrubDelayMs === undefined ? {} : { rescrub: { delayMs: o.rescrubDelayMs } }),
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
  const close = async () => {
    await app.close();
    knownSecrets.remove(NAVER_ID);
    knownSecrets.remove(NAVER_SECRET);
  };
  // `shared`: one app for a whole describe — closed by its caller (`close`), not after each test.
  if (!o.shared) closers.push(close);
  const f = await createFamily(app);
  return { app, f, log, close };
}

describe("through the real runner's masking order (#362 round 1)", () => {
  const NUMBER = "126.9707123";
  afterEach(() => knownSecrets.remove(NUMBER));

  it("C15: a coordinate the runner masked — nothing to choose, so no list and no [숨김] part, stored or streamed (#429); the model is told", async () => {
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
    expect(a.parts.map((p) => p.type)).toEqual(["text", "tool_call", "tool_result", "text"]);
    expect(JSON.stringify(a.parts.filter((p) => p.type === "text"))).not.toContain(REDACTED);
    expect(a.events.filter((e) => (e as { type?: string }).type === "part_update")).toEqual([]);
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

/**
 * #362 round 3: a row without coordinates links to the first 150 characters of its name and address. A secret past
 * them is masked in its address cell and leaves the link — registered before the answer (masked as the skill's result
 * comes in, the real runner's order) or after it (read, replayed, and stored by the rescrub): the same link. One that
 * starts in them leaves no link either way.
 */
describe("the link's 150 characters (#362 rounds 3–4, C1·C15)", () => {
  /**
   * A row without coordinates links to the first 150 characters of its name and address. A secret whose first
   * character is at `at` (from 0) in those words: 17 and 142~149 in them (142: 8 of its characters in the link; 143~149:
   * 1~7, fewer than a masked tail holds — round 4), 150, 151 and 158 past them. Registered before the answer (masked as
   * the skill's result comes in, the real runner's order) and after it (read, replayed, and stored by the rescrub):
   * the same cell, and the same link — or none. A secret of its own at each place (one registry for every app).
   */
  const AT = [17, 142, 143, 144, 145, 146, 147, 148, 149, 150, 151, 158];
  const secretAt = (at: number) => `synthFarSecret7Qw3Zp${at}`;
  /** Name (7) + space + "서울특별시 중구 " (9) + filler: the secret at `at`. */
  const addressAt = (at: number) => `서울특별시 중구 ${"가".repeat(at - 17)}${secretAt(at)} 9-9`;
  // The search's words say where: "먼 곳 143".
  const output = (query: string) => {
    const at = Number(/(\d+)$/.exec(query)?.[1] ?? 17);
    return JSON.stringify({
      ok: true,
      places: [{ name: "합성 먼 가게", category: "카페", address: addressAt(at), roadAddress: "" }],
    });
  };
  const linkOf = (parts: readonly MessagePart[]) => tables(parts)[0]!.map!.places[0]!.url;
  const cellOf = (parts: readonly MessagePart[]) => tables(parts)[0]!.rows[0]!.address;
  type Real = Awaited<ReturnType<typeof startReal>>;
  /** Registered before the answer; after it, read and replayed (its rescrub waits 10 minutes); after it, rescrubbed. */
  let before: Real;
  let after: Real;
  let rescrubbed: Real;
  beforeAll(async () => {
    // Three apps (a few seconds on CI): a limit of their own.
    before = await startReal(output, { shared: true });
    after = await startReal(output, { rescrubDelayMs: 600_000, shared: true });
    rescrubbed = await startReal(output, { rescrubDelayMs: 0, shared: true });
  }, 30_000);
  afterAll(async () => {
    for (const r of [before, after, rescrubbed]) await r?.close();
  });
  afterEach(() => {
    for (const at of AT) knownSecrets.remove(secretAt(at));
  });

  it.each(AT)(
    "a secret in a row's address from %i — the same link (or none) registered before or after the answer",
    async (at) => {
      const secret = secretAt(at);
      const address = addressAt(at);
      // Two answers stored as they came: one to read and replay, one to rescrub.
      const c2 = after.app.conversations!.create(after.f.users.owner.id);
      const a2 = await ask(after.app, after.f.cookies.owner, c2.id, `/places 먼 곳 ${at}`);
      expect(cellOf(a2.parts)).toBe(address);
      const c3 = rescrubbed.app.conversations!.create(rescrubbed.f.users.owner.id);
      const a3 = await ask(rescrubbed.app, rescrubbed.f.cookies.owner, c3.id, `/places 먼 곳 ${at}`);
      knownSecrets.add(secret);
      // Before the answer: masked as the skill's result comes in.
      const c1 = before.app.conversations!.create(before.f.users.owner.id);
      const a1 = await ask(before.app, before.f.cookies.owner, c1.id, `/places 먼 곳 ${at}`);
      const masked = cellOf(a1.parts);
      expect(masked).toBe(address.replace(secret, REDACTED));
      const shown = linkOf(a1.parts);
      if (at >= 150)
        expect(new URL(shown).searchParams.get("query")).toBe(
          [...`합성 먼 가게 ${address}`].slice(0, 150).join("").trim(),
        );
      else expect(shown).toBe("");
      // After the answer: read and replayed before the rescrub.
      const read = await readBack(after.app, after.f.cookies.owner, c2.id);
      const replay = await replayed(after.app, after.f.cookies.owner, a2.run.id);
      const update = replay.events.find((e) => e.type === "part_update") as { part: MessagePart };
      for (const parts of [read.parts, [update.part]]) {
        expect(cellOf(parts)).toBe(masked);
        expect(linkOf(parts)).toBe(shown);
      }
      // And as the background rescrub stores it.
      await rescrubbed.app.storedRescrub!.idle();
      const stored = rescrubbed.app.conversations!.messageById(a3.run.assistantMessageId)!
        .parts as MessagePart[];
      expect(cellOf(stored)).toBe(masked);
      expect(linkOf(stored)).toBe(shown);
    },
    // Three answers and a rescrub each (0.5–1.5 s here, a few times that on CI): a limit of its own.
    20_000,
  );
});
