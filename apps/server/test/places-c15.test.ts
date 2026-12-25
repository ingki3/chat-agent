import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CSRF_HEADER,
  Message,
  placeTablePart,
  publicParts,
  REDACTED,
  SharedView,
  StreamEvent,
  type MessagePart,
  type Run,
} from "@agentlee/shared";
import { SELFTEST_SKILL } from "@agentlee/mcp-tools/skills";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { judgePlaceLists, newPlaceScan, placesStored } from "../src/conversations/place-lists.js";
import { messageShell } from "../src/conversations/store.js";
import { createTestDb } from "../src/db/client.js";
import type { SkillRunner } from "../src/mcp/service.js";
import { RuntimeRegistry } from "../src/runtime/adapter.js";
import {
  defaultScript,
  fakeGateCount,
  FakeRuntime,
  releaseGate,
  type FakeScript,
  type FakeStep,
} from "../src/runtime/fake.js";
import { fixturePlacesSkill } from "../src/runtime/fake-places.js";
import { RunManager } from "../src/runtime/runs.js";
import { KnownSecrets, knownSecrets } from "../src/secrets/known.js";
import { storedParts } from "../src/secrets/serialized.js";
import { createFamily } from "./helpers/permission-matrix.js";

/**
 * #362 C15 — one judgement of a place list, wherever it is written and read (the design v5 of PR #395, its table of
 * regression rows 1–7, 23–26, 32–36 and 46). Each reader — the stored message and its stored updates, the messages
 * API, a message's versions, a live and a snapshot share, the replay and a page's live stream (a real SSE connection)
 * — gets the same part, at every step of a run: a value registered before it, while it runs, before and after the
 * background rescrub, at its end and across a restart. FakeRuntime with the scripted place search (fake-places.ts);
 * every value is synthetic.
 */

type App = Awaited<ReturnType<typeof buildApp>>;
type Db = ReturnType<typeof createTestDb>;
type Family = Awaited<ReturnType<typeof createFamily>>;
type T = { app: App; db: Db; f: Family; base: string };

const closers: (() => Promise<unknown> | unknown)[] = [];
const used = new Set<string>();
afterEach(async () => {
  while (closers.length) await closers.pop()!();
  for (const v of used) knownSecrets.remove(v);
  used.clear();
});
/** Registers a synthetic value (removed after the test). */
const register = (v: string) => {
  used.add(v);
  knownSecrets.add(v);
};

/** A run's steps by its message: `/c15 <id>` (`plan`), else the default script. */
const plans = new Map<string, FakeStep[]>();
let planNo = 0;
const plan = (steps: FakeStep[]) => {
  const id = `p${++planNo}`;
  plans.set(id, steps);
  return `/c15 ${id}`;
};
const gateName = (what: string) => `c15-${planNo + 1}-${what}`;
const script: FakeScript = (input, memory) => {
  const m = /^\/c15 (p\d+)$/.exec(input.text.trim());
  return m ? plans.get(m[1]!)! : defaultScript(input, memory);
};
const PLACES: FakeStep = { call: "skill_map-places-skill", input: { query: "나중" } };

/** Two places with coordinates: the list's last characters are its second link's (`LIST_END`). */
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
        lat: 37.55468,
        lng: 126.9707123,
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
/** A coordinate as the real runner hands it when it masked it: the list a masked record (`PLACES_HIDDEN`, ④ only). */
const MASKED_COORDINATE = REDACTED;
const LIST_END = `9688000"}]}}`;

async function start(o: { run?: SkillRunner; rescrubDelayMs?: number } = {}): Promise<T> {
  const places = fixturePlacesSkill();
  const db = createTestDb();
  const runtimes = new RuntimeRegistry();
  runtimes.register(new FakeRuntime({ script, runTools: true }));
  const app = await buildApp(loadConfig({ NODE_ENV: "test" }), {
    db,
    logger: false,
    runtimes,
    runs: { flushMs: 0, interruptGraceMs: 200 },
    rescrub: { delayMs: o.rescrubDelayMs ?? 600_000 },
    mcp: {
      skills: [SELFTEST_SKILL, places.skill],
      fixtureSkills: { names: new Set([places.skill.name]), run: o.run ?? later },
    },
  });
  closers.push(() => app.close());
  const f = await createFamily(app);
  await app.listen({ host: "127.0.0.1", port: 0 });
  return { app, db, f, base: `http://127.0.0.1:${(app.server.address() as AddressInfo).port}` };
}

/** The background rescrub's pass, now (the apps here wait 10 minutes for it): every value pending. */
async function rescrubNow(app: App) {
  const r = app.storedRescrub! as unknown as {
    timer?: ReturnType<typeof setTimeout>;
    schedule(o: object, delay: number): void;
  };
  clearTimeout(r.timer);
  r.timer = undefined;
  r.schedule({}, 0);
  await app.storedRescrub!.idle();
}

const headers = (cookie: string) => ({
  host: "localhost:3000",
  cookie,
  origin: "http://localhost:3000",
  [CSRF_HEADER]: "1",
  "content-type": "application/json",
});

async function post(t: T, conversationId: string, text: string): Promise<Run> {
  const res = await t.app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/messages`,
    headers: headers(t.f.cookies.owner),
    payload: { text },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { run: Run }).run;
}

async function ended(t: T, id: string) {
  for (let i = 0; i < 1000; i++) {
    if (t.app.runs!.get(id)!.endedAt !== null) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("run did not end");
}

const tables = (parts: readonly MessagePart[]) => parts.filter((p) => p.type === "table");
const isUpdate = (e: unknown, at: number): e is { part: MessagePart } =>
  (e as { type?: string }).type === "part_update" && (e as { partIndex?: number }).partIndex === at;
const storedEvents = (db: Db, runId: string) =>
  (
    db.$client.prepare("select data from run_events where run_id = ? order by seq").all(runId) as {
      data: string;
    }[]
  ).map((r) => r.data);
const lastSeq = (db: Db, runId: string) =>
  (db.$client.prepare("select max(seq) as s from run_events where run_id = ?").get(runId) as { s: number }).s;

/** The answer as the messages API answers it (200, read with the page's schema). */
async function readBack(t: T, cookie: string, conversationId: string) {
  const res = await t.app.inject({
    method: "GET",
    url: `/api/conversations/${conversationId}/messages`,
    headers: { host: "localhost:3000", cookie },
  });
  expect(res.statusCode, res.body).toBe(200);
  const items = z.object({ items: z.array(Message) }).parse(res.json()).items;
  return { parts: items.at(-1)!.parts, id: items.at(-1)!.id, body: res.body };
}
/** The answer's versions as the API answers them (200, the schema). */
async function versionsOf(t: T, conversationId: string, messageId: string) {
  const res = await t.app.inject({
    method: "GET",
    url: `/api/conversations/${conversationId}/messages/${messageId}/versions`,
    headers: { host: "localhost:3000", cookie: t.f.cookies.owner },
  });
  expect(res.statusCode, res.body).toBe(200);
  return z
    .object({ items: z.array(Message) })
    .parse(res.json())
    .items.at(-1)!.parts;
}
/** A share of the conversation to the family's other member: its id. */
async function share(t: T, conversationId: string, mode: "live" | "snapshot", boundary?: string) {
  const res = await t.app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/shares`,
    headers: headers(t.f.cookies.owner),
    payload: {
      target: { audience: "users", userIds: [t.f.users.shared.id] },
      mode,
      ...(boundary ? { boundaryMessageId: boundary } : {}),
    },
  });
  expect(res.statusCode, res.body).toBe(201);
  return (res.json() as { id: string }).id;
}
/** The share as its viewer reads it (200, the schema): the answer's parts. */
async function sharedRead(t: T, shareId: string) {
  const res = await t.app.inject({
    method: "GET",
    url: `/api/shares/${shareId}/view`,
    headers: { host: "localhost:3000", cookie: t.f.cookies.shared },
  });
  expect(res.statusCode, res.body).toBe(200);
  const view = SharedView.parse(res.json());
  return view.messages.filter((m) => m.role === "assistant").at(-1)!.parts;
}
/** An ended run's whole stream as a page replays it over HTTP, read with the stream's schema. */
async function replayed(t: T, runId: string) {
  const res = await t.app.inject({
    method: "GET",
    url: `/api/runs/${runId}/events`,
    headers: { host: "localhost:3000", cookie: t.f.cookies.owner },
  });
  expect(res.statusCode).toBe(200);
  return res.body.split("\n\n").flatMap((frame) => {
    const data = frame.split("\n").find((l) => l.startsWith("data: "));
    return data ? [StreamEvent.parse(JSON.parse(data.slice("data: ".length)))] : [];
  });
}

/** A page's live stream of a run: a real SSE connection, its frames as they come (read with the stream's schema). */
async function liveStream(t: T, runId: string) {
  const res = await fetch(`${t.base}/api/runs/${runId}/events`, {
    headers: { host: "localhost:3000", cookie: t.f.cookies.owner },
  });
  expect(res.status).toBe(200);
  const frames: { id: number; data: StreamEvent }[] = [];
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let done = false;
  closers.push(() => reader.cancel().catch(() => {}));
  /** Reads until a frame with an id of at least `seq` came (or the stream ended). */
  const upTo = async (seq: number) => {
    while (!done && !frames.some((f) => f.id >= seq)) {
      const r = await reader.read().catch(() => ({ value: undefined, done: true as const }));
      if (r.done) {
        done = true;
        break;
      }
      buf += decoder.decode(r.value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i).split("\n");
        buf = buf.slice(i + 2);
        const id = block.find((l) => l.startsWith("id: "));
        const data = block.find((l) => l.startsWith("data: "));
        if (id && data)
          frames.push({ id: Number(id.slice(4)), data: StreamEvent.parse(JSON.parse(data.slice(6))) });
      }
    }
  };
  return { frames, upTo };
}
type Live = Awaited<ReturnType<typeof liveStream>>;

type Run15 = { t: T; conversationId: string; run: Run; shareId: string; sse: Live };

/** Waits until the run waits at a gate (one at a time here) or has ended: nothing of it moves meanwhile. */
async function parked(r: Run15) {
  for (let i = 0; i < 1000; i++) {
    if (fakeGateCount() === 1 || r.t.app.runs!.get(r.run.id)!.endedAt !== null) return;
    await new Promise((res) => setTimeout(res, 10));
  }
  throw new Error("never parked");
}
/** Lets the run go on from gate `g` to its next gate, or its end. */
async function next(r: Run15, g: string) {
  releaseGate(g);
  await parked(r);
}

/** Starts `steps` as an answer with a live share of it and a page's live stream open on it. */
async function begin(t: T, steps: FakeStep[]): Promise<Run15> {
  const c = t.app.conversations!.create(t.f.users.owner.id);
  const shareId = await share(t, c.id, "live");
  const run = await post(t, c.id, plan(steps));
  const sse = await liveStream(t, run.id);
  return { t, conversationId: c.id, run, shareId, sse };
}

/**
 * Every reader's part at public index `at`, at this step: the stored message, each stored update of that index, the
 * messages API, the live share, the replay (what a page that connects now gets first) and the last update the page's
 * live stream got. All of them `expect`ed to be the stored message's part — which is returned.
 */
async function agree(r: Run15, at = 3): Promise<MessagePart> {
  const { app, db } = r.t;
  const message = publicParts(
    app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
  )[at]!;
  await r.sse.upTo(lastSeq(db, r.run.id));
  const updates = (es: unknown[]) =>
    es.filter((e) => isUpdate(e, at)).map((e) => (e as { part: MessagePart }).part);
  const seen = {
    stored: updates(storedEvents(db, r.run.id).map((d) => JSON.parse(d) as unknown)),
    replay: updates(app.runs!.eventsAfter(r.run.id, -1).map((e) => e.data)),
    live: updates(r.sse.frames.map((f) => f.data)).at(-1),
    api: (await readBack(r.t, r.t.f.cookies.owner, r.conversationId)).parts[at],
    share: (await sharedRead(r.t, r.shareId))[at],
  };
  expect(seen).toEqual({
    stored: seen.stored.map(() => message),
    replay: seen.replay.map(() => message),
    live: message,
    api: message,
    share: message,
  });
  expect(seen.stored.length).toBeGreaterThan(0);
  return message;
}

const HIDDEN: MessagePart = { type: "text", text: REDACTED };
const isList = (p: MessagePart | undefined) => p?.type === "table" && "map" in p;

/** The answer `/places 나중` makes (no gate), stored: its conversation, run and list. */
async function answered(t: T) {
  const c = t.app.conversations!.create(t.f.users.owner.id);
  const run = await post(
    t,
    c.id,
    plan([{ text: "장소를 찾아볼게요. " }, PLACES, { text: "찾은 장소를 정리했어요." }]),
  );
  await ended(t, run.id);
  const parts = t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
  const list = publicParts(parts)[3]!;
  expect(isList(list)).toBe(true);
  return { conversationId: c.id, run, list, parts };
}

/** Every reader of an ended answer (API, versions, live and snapshot shares, the replay over HTTP), with its schema. */
async function readers(
  t: T,
  a: { conversationId: string; run: Run },
  shares: { live: string; snapshot: string },
) {
  const api = await readBack(t, t.f.cookies.owner, a.conversationId);
  const replay = await replayed(t, a.run.id);
  expect(replay.at(-1)).toMatchObject({ type: "done" });
  return {
    api: api.parts[3],
    versions: (await versionsOf(t, a.conversationId, a.run.assistantMessageId))[3],
    live: (await sharedRead(t, shares.live))[3],
    snapshot: (await sharedRead(t, shares.snapshot))[3],
    replay: replay.filter((e) => isUpdate(e, 3)).map((e) => (e as { part: MessagePart }).part),
  };
}
/**
 * Each reader of an ended answer whose stored JSON text still holds a value (until the rescrub stores it replaced): its
 * status — and none of them, nor the replay, sends the value.
 */
async function refusals(
  t: T,
  a: { conversationId: string; run: Run },
  shares: { live: string; snapshot: string },
  values: readonly string[],
) {
  const get = async (url: string, cookie: string) => {
    const res = await t.app.inject({ method: "GET", url, headers: { host: "localhost:3000", cookie } });
    for (const v of values) expect(res.body).not.toContain(v);
    return res.statusCode;
  };
  const { owner, shared } = t.f.cookies;
  const replay = await t.app.inject({
    method: "GET",
    url: `/api/runs/${a.run.id}/events`,
    headers: { host: "localhost:3000", cookie: owner },
  });
  for (const v of values) expect(replay.body).not.toContain(v);
  return {
    api: await get(`/api/conversations/${a.conversationId}/messages`, owner),
    versions: await get(
      `/api/conversations/${a.conversationId}/messages/${a.run.assistantMessageId}/versions`,
      owner,
    ),
    live: await get(`/api/shares/${shares.live}/view`, shared),
    snapshot: await get(`/api/shares/${shares.snapshot}/view`, shared),
  };
}
const sameEverywhere = (seen: Awaited<ReturnType<typeof readers>>, part: MessagePart) =>
  expect(seen).toEqual({
    api: part,
    versions: part,
    live: part,
    snapshot: part,
    replay: seen.replay.map(() => part),
  });

// ---------------------------------------------------------------------------------------------------------------
// Rows 1–3 (round 6 P1): a value that starts with a place list's key — every reader serves the list as stored.

describe("C15 round 6 (#362): a value starting with a place list's own text", () => {
  const PROVIDER = "providerSynthQ7x2";

  it("C15 round 6: a value starting with a place list's key — every reader serves the stored list (before the rescrub)", async () => {
    const t = await start();
    const a = await answered(t);
    const shares = {
      live: await share(t, a.conversationId, "live"),
      snapshot: await share(t, a.conversationId, "snapshot", a.run.assistantMessageId),
    };
    register(PROVIDER);
    sameEverywhere(await readers(t, a, shares), a.list);
  });

  it("C15 round 6: a value starting with a place list's key — every reader serves the stored list (after the rescrub)", async () => {
    const t = await start();
    const a = await answered(t);
    const shares = {
      live: await share(t, a.conversationId, "live"),
      snapshot: await share(t, a.conversationId, "snapshot", a.run.assistantMessageId),
    };
    register(PROVIDER);
    await rescrubNow(t.app);
    const raw = (
      t.db.$client.prepare("select parts from messages where id = ?").get(a.run.assistantMessageId) as {
        parts: string;
      }
    ).parts;
    // Its keys as they were.
    expect(raw).toContain('"provider":"naver_local_search"');
    expect(publicParts(JSON.parse(raw) as MessagePart[])[3]).toEqual(a.list);
    sameEverywhere(await readers(t, a, shares), a.list);
  });

  // The list's own text of 8 characters or more — keys and values both — each the start of a value.
  const TOKENS = ["provider", "category", "naver_local_search", "네이버 지역 검색"];
  it.each(TOKENS)(
    "C15 round 6: every structural token of a place list as a value's start — %s",
    async (token) => {
      const t = await start();
      const a = await answered(t);
      expect(JSON.stringify(a.list)).toContain(`"${token}"`);
      const shares = {
        live: await share(t, a.conversationId, "live"),
        snapshot: await share(t, a.conversationId, "snapshot", a.run.assistantMessageId),
      };
      register(`${token}Synth9`);
      const before = await readers(t, a, shares);
      await rescrubNow(t.app);
      const stored = publicParts(
        t.app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[],
      )[3]!;
      // The list as stored — or, a value's own text masked, the [숨김] part — the same in every reader, before and
      // after the rescrub.
      expect(isList(stored) ? stored : HIDDEN).toEqual(stored);
      sameEverywhere(before, stored);
      sameEverywhere(await readers(t, a, shares), stored);
    },
    10_000,
  );
});

// ---------------------------------------------------------------------------------------------------------------
// Rows 4–7 (round 6 P2, v4 row 7): a value registered while the answer runs — at every step one part everywhere.

describe("C15 round 6 (#362): registered while the answer runs", () => {
  /** text, the place search, text, gate 1, text, gate 2, text. */
  const steps = (g1: string, g2: string): FakeStep[] => [
    { text: "장소를 찾아볼게요. " },
    PLACES,
    { text: "목록 뒤 글 " },
    { gate: g1 },
    { text: "다음 글 " },
    { gate: g2 },
    { text: "끝 글" },
  ];

  it("C15 round 6: registered mid-run, then the rescrub, then the next save — one part everywhere at every step", async () => {
    const t = await start();
    const [g1, g2] = [gateName("1"), gateName("2")];
    const r = await begin(t, steps(g1, g2));
    await parked(r);
    expect(isList(await agree(r))).toBe(true);
    // A value at the list's update event (its `}` after the list): registered now.
    register(`${LIST_END}}`);
    expect(await agree(r)).toEqual(HIDDEN);
    await rescrubNow(t.app);
    expect(await agree(r)).toEqual(HIDDEN);
    await next(r, g1);
    expect(await agree(r)).toEqual(HIDDEN);
    await next(r, g2);
    await ended(t, r.run.id);
    expect(await agree(r)).toEqual(HIDDEN);
    const replay = await replayed(t, r.run.id);
    expect(
      replay
        .filter((e) => isUpdate(e, 3))
        .map((e) => (e as { part: MessagePart }).part)
        .at(-1),
    ).toEqual(HIDDEN);
  }, 20_000);

  it("C15 round 6: registered mid-run, then the rescrub — across a restart", async () => {
    const t = await start();
    const [g1, g2] = [gateName("1"), gateName("2")];
    const r = await begin(t, steps(g1, g2));
    await parked(r);
    register(`${LIST_END}}`);
    await rescrubNow(t.app);
    // The process dies here: a new one recovers the run.
    const manager = new RunManager(t.db, t.app.conversations!, new RuntimeRegistry(), t.app.appEvents);
    expect(manager.recover()).toBe(1);
    const message = publicParts(
      t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
    );
    expect(message[3]).toEqual(HIDDEN);
    const updates = storedEvents(t.db, r.run.id)
      .map((d) => StreamEvent.parse(JSON.parse(d)))
      .filter((e) => isUpdate(e, 3));
    expect(updates.map((e) => (e as { part: MessagePart }).part)).toEqual(updates.map(() => HIDDEN));
    expect((await readBack(t, t.f.cookies.owner, r.conversationId)).parts[3]).toEqual(HIDDEN);
  }, 20_000);

  /**
   * Values only at a boundary the list has while it is last: the stored array's `]` (row 7's `LIST_END + "]"`) and the
   * API's `],"runtime"`. Registered before the list is added or while it is last; the answer goes on after it and ends.
   * While it runs a list once hidden stays hidden; the answer's end judges it from the list as made (design v5 2.4).
   */
  const EDGES = [
    { what: "the stored array's end", value: `${LIST_END}]` },
    { what: "the API's array end", value: `${LIST_END}],"runtime"` },
  ];
  describe.each(EDGES)("a value at $what", ({ value }) => {
    const edgeSteps = (g0: string, g1: string, g2: string): FakeStep[] => [
      { text: "장소를 찾아볼게요. " },
      { gate: g0 },
      PLACES,
      { gate: g1 },
      { text: "목록 뒤 글 " },
      { gate: g2 },
      { text: "끝 글" },
    ];
    it.each(["before the list", "while the list is last"])(
      "C15 round 6: registered %s — one part everywhere at every step, the list at the end",
      async (when) => {
        const t = await start();
        const [g0, g1, g2] = [gateName("0"), gateName("1"), gateName("2")];
        const r = await begin(t, edgeSteps(g0, g1, g2));
        await parked(r);
        if (when === "before the list") register(value);
        await next(r, g0);
        if (when !== "before the list") register(value);
        expect(await agree(r)).toEqual(HIDDEN);
        await next(r, g1);
        expect(await agree(r)).toEqual(HIDDEN);
        await next(r, g2);
        await ended(t, r.run.id);
        expect(isList(await agree(r))).toBe(true);
      },
      20_000,
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Rows 23–26 (design v3).

describe("C15 v3 (#362): what is around the list", () => {
  /** The list's end and the text part after it, whose text begins with the mask: complete only when that part is masked. */
  const AT_MASK = `${LIST_END},{"type":"text","text":"${REDACTED}`;

  it("C15 v3: a new value that only masks a neighbour completes an older one at the list's edge", async () => {
    const t = await start();
    register(AT_MASK);
    // Applied to every row already: only the new value is pending when the answer is read.
    await rescrubNow(t.app);
    const a = await answered(t);
    const shares = {
      live: await share(t, a.conversationId, "live"),
      snapshot: await share(t, a.conversationId, "snapshot", a.run.assistantMessageId),
    };
    // Only the text after the list: masked, it completes the older value at the list's edge.
    register("찾은 장소를 정리");
    const before = await readers(t, a, shares);
    sameEverywhere(before, HIDDEN);
    await rescrubNow(t.app);
    const stored = publicParts(
      t.app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[],
    );
    expect(stored[3]).toEqual(HIDDEN);
    // The neighbour masked by the stored rules — not replaced.
    expect(stored[4]).toEqual({ type: "text", text: `${REDACTED}했어요.` });
    sameEverywhere(await readers(t, a, shares), HIDDEN);
  }, 10_000);

  it("C15 v3: the list's edge changes within one registry generation", async () => {
    // The list last hides it (a value at the array's end); then the text after it — the other way: the text after it
    // completes a value with the list.
    const t = await start();
    const value = `${LIST_END},{"type":"text","text":"목록 뒤`;
    register(value);
    const [g1, g2] = [gateName("1"), gateName("2")];
    const r = await begin(t, [
      { text: "장소를 찾아볼게요. " },
      PLACES,
      { gate: g1 },
      { text: "목록 뒤 글 " },
      { gate: g2 },
      { text: "끝 글" },
    ]);
    await parked(r);
    expect(isList(await agree(r))).toBe(true);
    await next(r, g1);
    expect(await agree(r)).toEqual(HIDDEN);
    await next(r, g2);
    await ended(t, r.run.id);
    expect(await agree(r)).toEqual(HIDDEN);
    // The text after it: its own words (the value is the list's and its together).
    const message = publicParts(
      t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
    );
    expect(message[4]).toEqual({ type: "text", text: "목록 뒤 글 끝 글" });
  }, 20_000);

  it("C15 v3: what the save changed around the list is judged before anything is sent", async () => {
    // The text after the list holds a value (masked as it streams); masked, it completes another at the list's edge.
    const t = await start();
    register(AT_MASK);
    register("이웃합성값Q7w2");
    const [g1, g2] = [gateName("1"), gateName("2")];
    const r = await begin(t, [
      { text: "장소를 찾아볼게요. " },
      PLACES,
      { gate: g1 },
      { text: "이웃합성값Q7w2 이후 글" },
      { gate: g2 },
    ]);
    await parked(r);
    expect(isList(await agree(r))).toBe(true);
    await next(r, g1);
    expect(await agree(r)).toEqual(HIDDEN);
    await next(r, g2);
    await ended(t, r.run.id);
    expect(await agree(r)).toEqual(HIDDEN);
    const message = publicParts(
      t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
    );
    expect(message[4]).toEqual({ type: "text", text: `${REDACTED} 이후 글` });
    // Every update the page got is a part the message held when it was sent: the list, then the [숨김] part.
    const sent = r.sse.frames.map((f) => f.data).filter((e) => isUpdate(e, 3));
    expect(sent.map((e) => (e as { part: MessagePart }).part)).toEqual([
      expect.objectContaining({ type: "table" }),
      HIDDEN,
    ]);
  }, 20_000);

  it("C15 v3: a plain [숨김] text is never taken for a place list", async () => {
    // A text part masked whole, and an update stored for it as [숨김] (an artifact card's, say) — written its own way
    // (spaced out): a place list's update would be written again as its message's part, this one is not one.
    const t = await start();
    const a = await answered(t);
    register("찾은 장소를 정리했어요.");
    await rescrubNow(t.app);
    const stored = publicParts(
      t.app.conversations!.messageById(a.run.assistantMessageId)!.parts as MessagePart[],
    );
    expect(stored[4]).toEqual(HIDDEN);
    const odd = JSON.stringify(
      { type: "part_update", messageId: a.run.assistantMessageId, partIndex: 4, part: HIDDEN },
      null,
      1,
    );
    const seq = lastSeq(t.db, a.run.id) + 1;
    t.db.$client
      .prepare("insert into run_events (run_id, seq, data, created_at) values (?, ?, ?, ?)")
      .run(a.run.id, seq, odd, Date.now());
    t.db.$client.prepare("update runs set next_event_seq = ? where id = ?").run(seq + 1, a.run.id);
    // A restart and a rescrub: the update is not a place list's — left as it is.
    t.db.$client.prepare("update runs set status = 'running', ended_at = null where id = ?").run(a.run.id);
    const manager = new RunManager(t.db, t.app.conversations!, new RuntimeRegistry(), t.app.appEvents);
    expect(manager.recover()).toBe(1);
    register("목록 뒤에도 없는 값");
    await rescrubNow(t.app);
    expect(
      t.db.$client.prepare("select data from run_events where run_id = ? and seq = ?").get(a.run.id, seq),
    ).toEqual({ data: odd });
    expect((await readBack(t, t.f.cookies.owner, a.conversationId)).parts[4]).toEqual(HIDDEN);
    expect(isList((await readBack(t, t.f.cookies.owner, a.conversationId)).parts[3])).toBe(true);
  }, 10_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Rows 32–36, 46 (designs v4–v5).

describe("C15 v4–v5 (#362): the one judgement while the answer runs", () => {
  // On CI's runners the escaped case took 14–31 s (its JSON escapes are read at every save) and the percent-encoded one
  // up to 21.5 s: over 20 s, both run in the tagged shard with a time limit of their own (principle T6).
  for (const { what, encode, options } of [
    {
      what: "percent-encoded",
      encode: (s: string) => [...s].map((c) => `%${c.charCodeAt(0).toString(16)}`).join(""),
      options: { tags: ["slow"], timeout: 30_000 },
    },
    {
      what: "escaped",
      encode: (s: string) =>
        [...s].map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
      options: { tags: ["slow"], timeout: 120_000 },
    },
  ])
    it(
      `C15 v4: a value spread past 16,384 characters by its encoding still reaches the list (${what})`,
      options,
      async () => {
        const t = await start();
        // From the list's end into the text after it: that text the value's rest, encoded — over 16,384 characters.
        const rest = "Q".repeat(5_600);
        const value = `${LIST_END},{"type":"text","text":"${rest}`;
        register(value);
        const encoded = encode(rest);
        expect(encoded.length).toBeGreaterThan(16_384);
        const gates = [gateName("1"), gateName("2"), gateName("3")];
        const quarter = Math.ceil(encoded.length / 4);
        const r = await begin(t, [
          { text: "장소를 찾아볼게요. " },
          PLACES,
          { gate: gates[0]! },
          { text: encoded.slice(0, quarter) },
          { gate: gates[1]! },
          { text: encoded.slice(quarter, 2 * quarter) },
          { gate: gates[2]! },
          { text: encoded.slice(2 * quarter) },
        ]);
        await parked(r);
        expect(isList(await agree(r))).toBe(true);
        for (const g of gates) {
          await next(r, g);
          await agree(r);
        }
        await ended(t, r.run.id);
        expect(await agree(r)).toEqual(HIDDEN);
      },
    );

  it("C15 v4: random steps — at every save the stored list is the one judgement of the stored answer, everywhere", async () => {
    // A seeded sequence of steps (text, a list, a value registered, the rescrub, the end) — after each, every reader
    // agrees and the stored answer is a fixed point of the judgement and of storage.
    const rand = rng(362);
    const pool = [`${LIST_END}]`, `${LIST_END},{"type":"text","text":"글`, `${LIST_END}}`, "글조각합성값9"];
    for (let round = 0; round < 3; round++) {
      const t = await start();
      const gates = [0, 1, 2, 3].map((k) => gateName(`${round}-${k}`));
      const r = await begin(t, [
        { text: "장소를 찾아볼게요. " },
        PLACES,
        { gate: gates[0]! },
        { text: "글조각합성" },
        { gate: gates[1]! },
        { text: "값9 글" },
        { gate: gates[2]! },
        { text: " 더 글" },
        { gate: gates[3]! },
      ]);
      await parked(r);
      for (const g of gates) {
        const step = rand(3);
        if (step === 0) register(pool[rand(pool.length)]!);
        else if (step === 1) await rescrubNow(t.app);
        await agree(r);
        const parts = t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[];
        const again = storedParts(parts);
        expect(again.ok && again.value).toEqual(parts);
        const row = t.app.conversations!.messageById(r.run.assistantMessageId)!;
        expect(judgePlaceLists(parts, messageShell(row), { events: new Set([3]) }).stored).toEqual(parts);
        await next(r, g);
      }
      await ended(t, r.run.id);
      await agree(r);
      for (const v of pool) knownSecrets.remove(v);
      while (closers.length) await closers.pop()!();
    }
  }, 60_000);

  it.each([2, 17, 40])(
    "C15 v5: masking the joined text twice changes nothing (n = %i)",
    async (n) => {
      // The joined text loses one `abcd` and one `wxyz` each time it is masked (the value spans the mask): storage
      // masks it to where it stops changing — the lists between the texts as they are.
      const t = await start();
      const g1 = gateName("1");
      const r = await begin(t, [
        { text: `${"abcd".repeat(n)}${REDACTED}` },
        PLACES,
        { text: "wxyz".repeat(n) },
        { gate: g1 },
        PLACES,
      ]);
      await parked(r);
      // Registered now: the texts are in the answer as they came.
      register(`abcd${REDACTED}wxyz`);
      await next(r, g1);
      await ended(t, r.run.id);
      const parts = publicParts(
        t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
      );
      const texts = parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text);
      expect(texts.slice(0, 2)).toEqual([REDACTED, ""]);
      expect(tables(parts)).toHaveLength(2);
      const stored = t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[];
      const twice = storedParts(stored);
      expect(twice.ok && twice.value).toEqual(stored);
      await agree(r, 3);
      // And the rescrub stores it as it is.
      await rescrubNow(t.app);
      expect(t.app.conversations!.messageById(r.run.assistantMessageId)!.parts).toEqual(stored);
      expect((await readBack(t, t.f.cookies.owner, r.conversationId)).parts).toEqual(publicParts(stored));
    },
    20_000,
  );

  describe("C15 v5: a value the stored masking makes at a list's edge hides the list only", () => {
    const X = "이웃합성값Q7w2";
    const CASES = [
      {
        what: "(가) across the list and its neighbour",
        values: [`${LIST_END},{"type":"text","text":"목록 뒤`],
        after: { text: "목록 뒤 글" },
        neighbour: { type: "text", text: "목록 뒤 글 끝" },
      },
      {
        what: "(나) made by masking the neighbour",
        values: [X, `${LIST_END},{"type":"text","text":"${REDACTED}`],
        after: { text: `${X} 이후 글` },
        neighbour: { type: "text", text: `${REDACTED} 이후 글 끝` },
      },
      {
        what: "(다) made by masking a reasoning neighbour",
        values: [X, `${LIST_END},{"type":"reasoning","text":"${REDACTED}`],
        after: { reasoning: `${X} 생각` },
        neighbour: { type: "reasoning", text: `${REDACTED} 생각` },
      },
      {
        what: "(라) made by replacing the neighbour",
        values: [`"text","text":"이웃전체Z9`, `${LIST_END},{"type":"text","text":"${REDACTED}"}`],
        after: { text: "이웃전체Z9 글" },
        neighbour: { type: "text", text: REDACTED },
        // Its own value is in its JSON text only (no field can be masked to take it out): until the rescrub stores it
        // replaced, a read answers 500 for it — as for any part (the HTTP's last check), not for the list.
        unread: true,
      },
    ] as const;
    it.each(CASES)(
      "$what — registered before the answer",
      async ({ values, after, neighbour }) => {
        const t = await start();
        for (const v of values) register(v);
        const r = await begin(t, [
          { text: "장소를 찾아볼게요. " },
          PLACES,
          after as FakeStep,
          { text: " 끝" },
        ]);
        await ended(t, r.run.id);
        expect(await agree(r)).toEqual(HIDDEN);
        const stored = t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[];
        const at = stored.findIndex((p) => p.type === "table" || (p.type === "text" && p.text === REDACTED));
        expect(stored[at + 1]).toEqual(neighbour);
        await rescrubNow(t.app);
        expect(t.app.conversations!.messageById(r.run.assistantMessageId)!.parts).toEqual(stored);
      },
      20_000,
    );
    it.each(CASES)(
      "$what — registered after the answer",
      async (c15) => {
        const { values, after, neighbour } = c15;
        const t = await start();
        const c = t.app.conversations!.create(t.f.users.owner.id);
        const shares = { live: await share(t, c.id, "live"), snapshot: "" };
        const run = await post(
          t,
          c.id,
          plan([{ text: "장소를 찾아볼게요. " }, PLACES, after as FakeStep, { text: " 끝" }]),
        );
        await ended(t, run.id);
        shares.snapshot = await share(t, c.id, "snapshot", run.assistantMessageId);
        const a = { conversationId: c.id, run };
        const list = publicParts(
          t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[],
        )[3]!;
        for (const v of values) register(v);
        if (!("unread" in c15)) sameEverywhere(await readers(t, a, shares), HIDDEN);
        // Its value in its JSON text only: each reader refuses (500) rather than send it — none sends the value.
        else {
          expect(await refusals(t, a, shares, values)).toEqual({
            api: 500,
            versions: 500,
            live: 500,
            snapshot: 500,
          });
          // #362 review round 8: the replay right after is its updates as stored — the list, whole (the value is in
          // its neighbour's JSON text, not in an update); after the rescrub it is the hidden part (below).
          const replay = (await replayed(t, run.id)).filter((e) => isUpdate(e, 3));
          expect(isList(list)).toBe(true);
          expect(replay.length).toBeGreaterThan(0);
          expect(replay.map((e) => (e as { part: MessagePart }).part)).toEqual(replay.map(() => list));
        }
        await rescrubNow(t.app);
        const stored = t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
        const at = stored.findIndex((p) => p.type === "text" && p.text === REDACTED);
        expect(stored[at + 1]).toEqual(neighbour);
        sameEverywhere(await readers(t, a, shares), HIDDEN);
        // #362 review round 9: the run's stored updates (`run_events.data` as written) follow the message the rescrub
        // stored — each update of the list's slot there, the hidden part (the replay above reads them through the run).
        const updates = storedEvents(t.db, run.id)
          .map((d) => JSON.parse(d) as unknown)
          .filter((e) => isUpdate(e, 3))
          .map((e) => (e as { part: MessagePart }).part);
        expect(updates.length).toBeGreaterThan(0);
        expect(updates).toEqual(updates.map(() => HIDDEN));
      },
      20_000,
    );
  });

  it("C15 v5: a run whose only list was masked when made still sends it once on its own", async () => {
    const t = await start({
      run: async () => ({
        ok: true,
        output: {
          ok: true,
          places: [
            {
              name: "합성 가게",
              category: "카페",
              address: "주소 1",
              roadAddress: "",
              lat: 37.55,
              lng: MASKED_COORDINATE,
            },
          ],
        },
      }),
    });
    const g1 = gateName("1");
    const r = await begin(t, [
      { text: "장소를 찾아볼게요. " },
      PLACES,
      { text: "뒤 글" },
      { gate: g1 },
      { text: " 끝" },
    ]);
    await parked(r);
    expect(await agree(r)).toEqual(HIDDEN);
    await next(r, g1);
    await ended(t, r.run.id);
    expect(await agree(r)).toEqual(HIDDEN);
    const message = publicParts(
      t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
    );
    // The words after it are a part of their own.
    expect(message[4]).toEqual({ type: "text", text: "뒤 글 끝" });
    const sent = r.sse.frames.map((f) => f.data).filter((e) => isUpdate(e, 3));
    expect(sent).toHaveLength(1);
    const replay = await replayed(t, r.run.id);
    expect(replay.filter((e) => isUpdate(e, 3)).map((e) => (e as { part: MessagePart }).part)).toEqual([
      HIDDEN,
    ]);
  }, 20_000);

  it.each([
    { what: "(가) a list hidden while it ran", hidden: true },
    { what: "(나) an open list", hidden: false },
    { what: "(다) a list masked when made", hidden: true, masked: true },
  ])(
    "C15 v5: a restart judges what was stored — $what",
    async ({ hidden, masked }) => {
      const t = await start(
        masked
          ? {
              run: async () => ({
                ok: true,
                output: {
                  ok: true,
                  places: [
                    {
                      name: "합성 가게",
                      category: "카페",
                      address: "주소 1",
                      roadAddress: "",
                      lat: 37.55,
                      lng: MASKED_COORDINATE,
                    },
                  ],
                },
              }),
            }
          : {},
      );
      // (가): hidden while it was last, then text after it (the answer as it ends would bring it back — it never ends).
      if (hidden && !masked) register(`${LIST_END}]`);
      const [g1, g2] = [gateName("1"), gateName("2")];
      const r = await begin(t, [
        { text: "장소를 찾아볼게요. " },
        PLACES,
        { gate: g1 },
        { text: "뒤 글" },
        { gate: g2 },
      ]);
      await parked(r);
      await next(r, g1);
      const before = await agree(r);
      expect(isList(before)).toBe(!hidden);
      const manager = new RunManager(t.db, t.app.conversations!, new RuntimeRegistry(), t.app.appEvents);
      expect(manager.recover()).toBe(1);
      const message = publicParts(
        t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[],
      );
      expect(message[3]).toEqual(before);
      const updates = storedEvents(t.db, r.run.id)
        .map((d) => StreamEvent.parse(JSON.parse(d)))
        .filter((e) => isUpdate(e, 3))
        .map((e) => (e as { part: MessagePart }).part);
      expect(updates).toEqual(updates.map(() => before));
      expect((await readBack(t, t.f.cookies.owner, r.conversationId)).parts[3]).toEqual(before);
    },
    20_000,
  );
});

describe("C15 round 7 (#362): an internal part masked whole stays internal — one public index everywhere", () => {
  // The review's run: reasoning, a text, the place search, a text — a value that takes the reasoning part whole. Its
  // list was streamed at public index 3 (the reasoning is never public): every reader has it there, as a list.
  const STEPS: FakeStep[] = [
    { reasoning: "예시추론합성" },
    { text: "목록을 확인합니다." },
    PLACES,
    { text: "마칩니다." },
  ];
  const VALUES = [
    { what: "its type's name", value: "reasoning", texts: ["목록을 확인합니다.", "마칩니다."] },
    {
      what: "across it and the next part",
      value: `"text":"예시추론합성"},{"type":"text`,
      texts: [REDACTED, "마칩니다."],
    },
  ];
  /** The public indices and part types of a stream's updates; each delta's index with its text. */
  const slots = (es: readonly unknown[]) =>
    (es as { type: string; partIndex: number; part: MessagePart }[])
      .filter((e) => e.type === "part_update")
      .map((e) => [e.partIndex, e.part.type]);
  const deltas = (es: readonly unknown[]) => {
    const out = new Map<number, string>();
    for (const e of es as { type: string; partIndex: number; text: string }[])
      if (e.type === "delta") out.set(e.partIndex, (out.get(e.partIndex) ?? "") + e.text);
    return out;
  };

  it.each(VALUES)(
    "registered before the answer: $what",
    async ({ value, texts }) => {
      const t = await start();
      register(value);
      const r = await begin(t, STEPS);
      await ended(t, r.run.id);
      await r.sse.upTo(lastSeq(t.db, r.run.id));
      const api = (await readBack(t, t.f.cookies.owner, r.conversationId)).parts;
      expect(api.map((p) => p.type)).toEqual(["text", "tool_call", "tool_result", "table", "text"]);
      expect(api.filter((p) => p.type === "text").map((p) => (p as { text: string }).text)).toEqual(texts);
      const live = r.sse.frames.map((f) => f.data);
      expect({
        stored: slots(storedEvents(t.db, r.run.id).map((d) => JSON.parse(d) as unknown)),
        live: slots(live),
        replay: slots(await replayed(t, r.run.id)),
      }).toEqual({ stored: [[3, "table"]], live: [[3, "table"]], replay: [[3, "table"]] });
      // The words after it were streamed at the index the message has them.
      expect(deltas(live).get(4)).toBe("마칩니다.");
      expect(isList(await agree(r))).toBe(true);
      // Stored as it is read: no public part where the reasoning was.
      const stored = t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[];
      expect(publicParts(stored)).toEqual(api);
      const again = storedParts(stored);
      expect(again.ok && again.value).toEqual(stored);
    },
    20_000,
  );

  it.each(VALUES)(
    "registered after the answer, then the rescrub: $what",
    async ({ value }) => {
      const t = await start();
      const c = t.app.conversations!.create(t.f.users.owner.id);
      const shares = { live: await share(t, c.id, "live"), snapshot: "" };
      const run = await post(t, c.id, plan(STEPS));
      await ended(t, run.id);
      shares.snapshot = await share(t, c.id, "snapshot", run.assistantMessageId);
      const a = { conversationId: c.id, run };
      const list = publicParts(
        t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[],
      )[3]!;
      expect(isList(list)).toBe(true);
      register(value);
      sameEverywhere(await readers(t, a, shares), list);
      await rescrubNow(t.app);
      sameEverywhere(await readers(t, a, shares), list);
      const stored = t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
      expect(publicParts(stored).map((p) => p.type)).toEqual([
        "text",
        "tool_call",
        "tool_result",
        "table",
        "text",
      ]);
      expect(slots(storedEvents(t.db, run.id).map((d) => JSON.parse(d) as unknown))).toEqual([[3, "table"]]);
    },
    20_000,
  );
});

describe("C15 round 8 (#362): an internal part left out is checked as left out — no list hidden by a seam", () => {
  // The review's answer: a text, the place search, then reasoning last. One value is in the reasoning part's JSON text
  // only (it is left out); the other is the list's end, a comma and `null` — what an array with that part only blanked
  // (not taken out) serializes to. The stored array has the list last: nothing there matches, the list stays a list.
  const STEPS: FakeStep[] = [{ text: "장소를 찾아볼게요. " }, PLACES, { reasoning: "추론전용합성R8" }];
  const VALUES = [`"reasoning","text":"추론전용합성R8`, `${LIST_END},null`];
  const slots = (es: readonly unknown[]) =>
    (es as { type: string; partIndex: number; part: MessagePart }[])
      .filter((e) => e.type === "part_update")
      .map((e) => [e.partIndex, e.part.type]);
  const PUBLIC = ["text", "tool_call", "tool_result", "table"];

  it("unit: storage takes the reasoning out and keeps the list", () => {
    const registry = new KnownSecrets();
    const list = placeTablePart(
      [
        {
          name: "합성 가게",
          category: "카페",
          address: "주소 1",
          roadAddress: "",
          lat: 37.5546,
          lng: 126.9707,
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
      "2026-12-21",
    ) as MessagePart;
    const parts: MessagePart[] = [
      { type: "text", text: "장소를 찾아볼게요. " },
      list,
      { type: "reasoning", text: "추론전용합성R8" },
    ];
    registry.add(`"reasoning","text":"추론전용합성R8`);
    // The list's last characters, a comma and null: in no stored text (the reasoning is taken out, not blanked).
    registry.add(`${JSON.stringify(list).slice(-12)},null`);
    const r = storedParts(parts, { registry });
    expect(r.ok && r.value).toEqual(parts.slice(0, 2));
  });

  it("registered before the answer: every reader has the list at 3", async () => {
    const t = await start();
    for (const v of VALUES) register(v);
    const r = await begin(t, STEPS);
    await ended(t, r.run.id);
    await r.sse.upTo(lastSeq(t.db, r.run.id));
    const api = (await readBack(t, t.f.cookies.owner, r.conversationId)).parts;
    expect(api.map((p) => p.type)).toEqual(PUBLIC);
    expect(isList(await agree(r))).toBe(true);
    const stored = t.app.conversations!.messageById(r.run.assistantMessageId)!.parts as MessagePart[];
    expect(stored.some((p) => p.type === "reasoning")).toBe(false);
    expect(publicParts(stored)).toEqual(api);
    expect({
      stored: slots(storedEvents(t.db, r.run.id).map((d) => JSON.parse(d) as unknown)),
      replay: slots(await replayed(t, r.run.id)),
    }).toEqual({ stored: [[3, "table"]], replay: [[3, "table"]] });
  }, 20_000);

  it("registered after the answer, then the rescrub: the message, its updates and the replay keep the list", async () => {
    const t = await start();
    const c = t.app.conversations!.create(t.f.users.owner.id);
    const shares = { live: await share(t, c.id, "live"), snapshot: "" };
    const run = await post(t, c.id, plan(STEPS));
    await ended(t, run.id);
    shares.snapshot = await share(t, c.id, "snapshot", run.assistantMessageId);
    const a = { conversationId: c.id, run };
    const list = publicParts(
      t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[],
    )[3]!;
    expect(isList(list)).toBe(true);
    for (const v of VALUES) register(v);
    sameEverywhere(await readers(t, a, shares), list);
    await rescrubNow(t.app);
    sameEverywhere(await readers(t, a, shares), list);
    const stored = t.app.conversations!.messageById(run.assistantMessageId)!.parts as MessagePart[];
    expect(stored.map((p) => p.type)).toEqual(PUBLIC);
    const updates = storedEvents(t.db, run.id)
      .map((d) => JSON.parse(d) as unknown)
      .filter((e) => isUpdate(e, 3))
      .map((e) => (e as { part: MessagePart }).part);
    expect(updates.length).toBeGreaterThan(0);
    expect(updates).toEqual(updates.map(() => list));
  }, 20_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Row 33's unit half (design v4–v5 2.4): the live judgement's scans, from where each unit grew, give what whole scans
// give — save after save, as a run saves its answer.

describe("C15 v4 (#362): the live judgement's scans give what whole scans give, save after save", () => {
  const LIST = placeTablePart(
    [
      {
        name: "합성 가게",
        category: "카페",
        address: "주소 1",
        roadAddress: "",
        lat: 37.55468,
        lng: 126.9707123,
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
    "2026-12-20 12:00 KST",
  ) as MessagePart;
  const shell = messageShell({
    id: "m-c15",
    conversationId: "c-c15",
    seq: 1,
    role: "assistant",
    runtime: null,
    model: null,
    effort: null,
    status: "streaming",
    revision: 0,
    replaces: null,
    createdAt: 0,
  });
  // Values at the units' boundaries, in the text and around the mask — and words of the texts.
  const VALUES = [
    `${LIST_END}]`,
    `${LIST_END},{"type":"text","text":"글`,
    `${LIST_END},{"type":"reasoning","text":"${REDACTED}`,
    `${LIST_END}],"runtime"`,
    `"part":{"type":"table"`,
    `,{"type":"table"`,
    "글조각합성값9",
    `abcd${REDACTED}wxyz`,
  ];
  const WORDS = ["글", "조각", "합성", "값9 ", "abcd", "wxyz", REDACTED, "%41", "\\", " "];

  it.each([1, 2, 3, 4, 5, 6])("seed %i", (seed) => {
    const rand = rng(seed);
    const registry = new KnownSecrets();
    const scan = newPlaceScan();
    const parts: MessagePart[] = [{ type: "text", text: "장소를 찾아볼게요. " }];
    const events = new Set<number>();
    for (let step = 0; step < 40; step++) {
      const op = rand(10);
      const last = parts.at(-1)!;
      if (op < 5) {
        const w = WORDS[rand(WORDS.length)]!;
        if (last.type === "text") last.text += w;
        else parts.push({ type: "text", text: w });
      } else if (op === 5) parts.push({ type: "reasoning", text: WORDS[rand(WORDS.length)]! });
      else if (op === 6 && parts.filter((p) => p.type === "table").length < 3) {
        parts.push({ ...LIST });
        events.add(publicParts(parts).length - 1);
      } else if (op === 7) registry.add(VALUES[rand(VALUES.length)]!, { fresh: true });
      else if (op === 8 && registry.list().length) registry.remove(registry.list()[0]!);
      const live = placesStored(parts, shell, { events, registry, scan });
      const whole = placesStored(parts, shell, { events, registry });
      expect(live, JSON.stringify({ step, parts, values: registry.list() })).toEqual(whole);
      // Committed: the lists as judged (a hidden one stays hidden), the rest as it came.
      if (live.ok) parts.forEach((p, k) => p.type === "table" && (parts[k] = live.value[k]!));
    }
  });
});

/** A seeded generator of integers below `n` (mulberry32, as the incremental scan's random tests). */
function rng(seed: number) {
  let a = seed >>> 0;
  return (n: number) => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
  };
}
